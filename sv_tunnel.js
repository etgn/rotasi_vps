#!/usr/bin/env node
// ===== sv_tunnel.js — Manajer Cloudflare Quick Tunnel (HTTPS/WSS publik) =====
// Port 80/443/8443 publik vps-bot dipegang proxy hosting bersama, sehingga
// satu-satunya jalur HTTPS bersertifikat valid adalah Cloudflare Tunnel.
// Skrip ini menjalankan cloudflared, mendaftarkan URL publik ke sv_realtime.js,
// dan menyinkronkan URL + token agent ke semua Instabox (pool 4 box).

import fs from 'fs';
import path from 'path';
import { spawn, execFile } from 'child_process';
import { createInterface } from 'readline';
import { fileURLToPath } from 'url';

const BASE_DIR = process.env.SV_BASE_DIR || path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.SV_DATA_DIR || path.join(BASE_DIR, 'sv_runtime');
const BINARY = process.env.SV_CLOUDFLARED || path.join(BASE_DIR, 'bin', 'cloudflared');
const LOCAL_URL = process.env.SV_LOCAL_URL || 'http://127.0.0.1:8787';
const REMOTE_HOSTS = String(process.env.SV_REMOTE_HOSTS || process.env.SV_REMOTE_HOST || 'vps-insta,vps-insta-2,vps-insta-3,vps-insta-4')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean);
const SYNC_REMOTE = process.env.SV_SYNC_REMOTE !== '0';
const REMOTE_DIR = process.env.SV_REMOTE_DIR || '/data/home/sv_agent';
const METRICS_ADDR = process.env.SV_TUNNEL_METRICS || '127.0.0.1:20245';
const TOKEN_FILE = path.join(DATA_DIR, 'internal_token');
const AGENT_TOKEN_FILE = path.join(DATA_DIR, 'agent_token');
const URL_FILE = path.join(DATA_DIR, 'tunnel_url');

function log(...args) {
    console.log(new Date().toISOString(), '[sv-tunnel]', ...args);
}

function readTrim(file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

let child = null;
let stopping = false;
let candidateUrl = '';
let activeUrl = '';
let verifiedUrl = '';
let verifyToken = 0;
const syncedUrlByHost = new Map();
const retryAtByHost = new Map();
let remoteSyncRunning = false;
let lastRegisterAt = 0;
const recentLines = [];

function rememberLine(line) {
    recentLines.push(line);
    if (recentLines.length > 20) recentLines.shift();
}

function validTunnelUrl(url) {
    return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?\.trycloudflare\.com$/i.test(String(url || ''));
}

async function postInternal(pathname, body) {
    const token = readTrim(TOKEN_FILE);
    if (!token) return { ok: false, error: 'internal_token belum ada' };
    const res = await fetch(`${LOCAL_URL}${pathname}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-sv-internal': token },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(6000),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    try { return JSON.parse(text); } catch { return { ok: true }; }
}

function writeUrlFile(url) {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
        const tmp = URL_FILE + '.tmp';
        fs.writeFileSync(tmp, url || '', { mode: 0o600 });
        fs.renameSync(tmp, URL_FILE);
    } catch (err) {
        console.error('[sv-tunnel] gagal tulis tunnel_url:', err?.message || err);
    }
}

function clearActive(reason) {
    activeUrl = '';
    verifiedUrl = '';
    if (reason) log('URL publik dikosongkan:', reason);
    writeUrlFile('');
    postInternal('/internal/register-tunnel', { url: '' }).catch(() => {});
}

async function verifyPublic(url, token) {
    for (let i = 0; i < 30; i++) {
        if (stopping || token !== verifyToken || candidateUrl !== url) return false;
        try {
            const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' } });
            if (res.ok) {
                const data = await res.json().catch(() => null);
                if (data && data.ok === true) return true;
            }
        } catch {}
        await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
}

async function onCandidate(url) {
    if (!validTunnelUrl(url) || url === candidateUrl) return;
    candidateUrl = url;
    const myToken = ++verifyToken;
    log('kandidat URL publik:', url);
    const ok = await verifyPublic(url, myToken);
    if (!ok || myToken !== verifyToken || candidateUrl !== url || stopping) {
        if (myToken === verifyToken && !stopping) log('verifikasi publik gagal/timeout untuk', url);
        return;
    }
    activeUrl = url;
    verifiedUrl = url;
    log('tunnel terverifikasi publik:', url);
    try {
        await postInternal('/internal/register-tunnel', { url });
        lastRegisterAt = Date.now();
        writeUrlFile(url);
    } catch (err) {
        console.error('[sv-tunnel] gagal register ke realtime:', err?.message || err);
    }
    retryAtByHost.clear();
    scheduleRemoteSyncSoon();
}

function scheduleRemoteSyncSoon() {
    setTimeout(() => { syncRemoteConfig().catch(() => {}); }, 300);
}

async function syncConfigToHost(host, url, agentToken) {
    const config = {
        agentId: host,
        endpoint: `${url}/internal/agent`,
        token: agentToken,
        fastIntervalMs: 1000,
        slowIntervalMs: 5000,
        speedIntervalMs: 300000,
        speedEnabled: true,
        postTimeoutMs: 6000,
    };
    await new Promise((resolve, reject) => {
        const remoteCmd = `mkdir -p ${REMOTE_DIR} && chmod 700 ${REMOTE_DIR} && umask 077 && cat > ${REMOTE_DIR}/agent_config.json.tmp && mv ${REMOTE_DIR}/agent_config.json.tmp ${REMOTE_DIR}/agent_config.json`;
        const p = spawn('ssh', [
            '-F', '/root/.ssh/config',
            '-o', 'BatchMode=yes',
            '-o', 'ConnectTimeout=8',
            '-o', 'StrictHostKeyChecking=no',
            '-o', 'UserKnownHostsFile=/dev/null',
            '-o', 'LogLevel=ERROR',
            host,
            remoteCmd,
        ], { stdio: ['pipe', 'ignore', 'pipe'] });
        let errText = '';
        p.stderr.on('data', (d) => { errText += String(d); });
        p.on('error', reject);
        p.stdin.on('error', () => {});
        p.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ssh exit ${code}: ${errText.trim().slice(0, 200)}`));
        });
        p.stdin.end(JSON.stringify(config, null, 2) + '\n');
    });
}

async function syncRemoteConfig() {
    if (!SYNC_REMOTE || !activeUrl || remoteSyncRunning) return;
    const url = activeUrl;
    const now = Date.now();
    const dueHosts = REMOTE_HOSTS.filter((host) => syncedUrlByHost.get(host) !== url && now >= (retryAtByHost.get(host) || 0));
    if (!dueHosts.length) return;
    remoteSyncRunning = true;
    try {
        const agentToken = readTrim(AGENT_TOKEN_FILE);
        if (!agentToken) throw new Error('agent_token belum ada');
        const results = await Promise.allSettled(dueHosts.map(async (host) => {
            await syncConfigToHost(host, url, agentToken);
            syncedUrlByHost.set(host, url);
            retryAtByHost.delete(host);
            log(`config agent ${host} disinkronkan ke`, `${url}/internal/agent`);
        }));
        results.forEach((result, idx) => {
            if (result.status === 'rejected') {
                const host = dueHosts[idx];
                retryAtByHost.set(host, Date.now() + 15000);
                console.error('[sv-tunnel] gagal sinkron config agent', host, ':', result.reason?.message || result.reason);
            }
        });
    } catch (err) {
        for (const host of dueHosts) retryAtByHost.set(host, Date.now() + 15000);
        console.error('[sv-tunnel] gagal sinkron config agent remote:', err?.message || err);
    } finally {
        remoteSyncRunning = false;
    }
}

function startChild() {
    if (stopping) return;
    candidateUrl = '';
    verifyToken++;
    log('menjalankan cloudflared →', LOCAL_URL);
    let proc;
    try {
        proc = spawn(BINARY, [
            'tunnel', '--url', LOCAL_URL, '--no-autoupdate', '--metrics', METRICS_ADDR,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
        console.error('[sv-tunnel] spawn gagal:', err?.message || err);
        setTimeout(startChild, 5000);
        return;
    }
    child = proc;
    const onLine = (line) => {
        if (!line) return;
        rememberLine(line);
        const m = line.match(/https:\/\/[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?\.trycloudflare\.com/i);
        if (m && m[0].toLowerCase() !== candidateUrl.toLowerCase()) {
            onCandidate(m[0]).catch((err) => console.error('[sv-tunnel] onCandidate error:', err?.message || err));
        }
    };
    createInterface({ input: proc.stdout }).on('line', onLine);
    createInterface({ input: proc.stderr }).on('line', onLine);
    proc.on('error', (err) => {
        console.error('[sv-tunnel] cloudflared error:', err?.message || err);
    });
    proc.on('exit', (code, signal) => {
        log(`cloudflared berhenti (code=${code}, signal=${signal || '-'})`);
        if (child === proc) child = null;
        verifyToken++;
        candidateUrl = '';
        if (!stopping) {
            clearActive('cloudflared berhenti');
            setTimeout(startChild, 3000);
        }
    });
}

function main() {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(BINARY)) {
        console.error('[sv-tunnel] binary cloudflared tidak ditemukan:', BINARY);
        process.exit(1);
    }
    log('mulai; binary:', BINARY, '| host agent:', REMOTE_HOSTS.join(', '));
    startChild();

    // Registrasi ulang berkala + sinkronisasi config remote yang tertunda.
    setInterval(async () => {
        if (stopping) return;
        if (activeUrl && activeUrl === verifiedUrl) {
            try {
                await postInternal('/internal/register-tunnel', { url: activeUrl });
                lastRegisterAt = Date.now();
                writeUrlFile(activeUrl);
            } catch (err) {
                console.error('[sv-tunnel] register ulang gagal:', err?.message || err);
            }
            syncRemoteConfig().catch(() => {});
        } else if (!activeUrl && candidateUrl) {
            // sedang verifikasi kandidat
        }
    }, 15000);
}

function shutdown(sig) {
    if (stopping) return;
    stopping = true;
    log('berhenti (', sig, ')');
    try { child?.kill('SIGTERM'); } catch {}
    try { writeUrlFile(''); } catch {}
    setTimeout(() => process.exit(0), 400);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => console.error('[sv-tunnel] unhandledRejection:', err?.message || err));
process.on('uncaughtException', (err) => console.error('[sv-tunnel] uncaughtException:', err?.message || err));

main();
