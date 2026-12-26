#!/usr/bin/env node
// ===== app_runner.mjs — Runner universal proses aplikasi di node pekerja =====
// Menjalankan perintah proyek apa pun (Node, Python, Go, shell, webhook/API, bot,
// scraper, worker AI) di bawah kendali lease supervisor:
//   - menunggu lease valid sebelum menjalankan aplikasi,
//   - mengirim heartbeat + status appConnected (opsional via healthUrl),
//   - menghentikan aplikasi (proses group) lalu keluar saat lease dicabut/diganti,
//   - melanjutkan sinyal SIGTERM/SIGINT dari systemd ke aplikasi dengan rapi.
//
// Dipakai oleh systemd unit hasil installer generic (mis. sv-app.service):
//   node /data/home/app/app_runner.mjs --dir /data/home/app
//
// Konfigurasi dibaca dari <dir>/app_config.json (field `run`), node config dari
// <dir>/node_config.json. Opsi lokal untuk debug: --no-lease (tanpa heartbeat).

import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { loadAppProfile, parseDotEnvText } from './app_profile.mjs';
import { startLeaseGuard, readNodeConfig } from './lease_guard.mjs';

function parseArgs(argv) {
    const out = { dir: '', config: '', nodeConfig: '', noLease: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dir' && argv[i + 1]) out.dir = argv[++i];
        else if (a === '--config' && argv[i + 1]) out.config = argv[++i];
        else if (a === '--node-config' && argv[i + 1]) out.nodeConfig = argv[++i];
        else if (a === '--no-lease') out.noLease = true;
        else if (a === '-h' || a === '--help') {
            console.log('Pemakaian: node app_runner.mjs [--dir DIR] [--config FILE] [--node-config FILE] [--no-lease]');
            process.exit(0);
        } else {
            console.error(`Argumen tidak dikenal: ${a}`);
            process.exit(2);
        }
    }
    return out;
}

function log(...args) {
    const line = [new Date().toISOString(), '[app-runner]', ...args].join(' ') + '\n';
    // Tulis sinkron agar log terakhir tidak hilang saat process.exit (mis. lease belum valid).
    try { fs.writeSync(1, line); } catch { try { console.log(line.trimEnd()); } catch {} }
}

function safeErr(err) {
    return String(err?.message || err || '')
        .replace(/ibk_[A-Za-z0-9._-]+/g, '[redacted]')
        .replace(/\s+/g, ' ')
        .slice(0, 240);
}

const args = parseArgs(process.argv.slice(2));
const appDir = path.resolve(args.dir || process.env.SV_APP_DIR || process.cwd());
const nodeConfigPath = args.nodeConfig || process.env.SV_NODE_CONFIG || path.join(appDir, 'node_config.json');

let profile;
try {
    profile = loadAppProfile({
        dir: appDir,
        configPath: args.config || undefined,
        profileId: process.env.SV_APP_PROFILE || undefined,
    });
} catch (err) {
    console.error('[app-runner] gagal memuat app_config:', safeErr(err));
    process.exit(1);
}

const run = profile.run || {};
const rawCommand = run.command;
if (!rawCommand || (Array.isArray(rawCommand) && !rawCommand.length)) {
    console.error('[app-runner] run.command belum diisi di app_config.json (contoh: ["node","index.js"] atau "python3 bot.py")');
    process.exit(1);
}

const commandSpec = Array.isArray(rawCommand)
    ? { bin: rawCommand[0], args: rawCommand.slice(1), shell: false }
    : { bin: '/bin/sh', args: ['-c', String(rawCommand)], shell: false };

const cwd = path.resolve(appDir, run.cwd || '.');
if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    console.error(`[app-runner] direktori kerja tidak ditemukan: ${cwd}`);
    process.exit(1);
}

const tmpDir = process.env.TMPDIR || profile.node.tmpDir || '/data/tmp';
try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {}

let dotEnvVars = {};
if (run.loadDotEnv !== false) {
    try {
        dotEnvVars = parseDotEnvText(fs.readFileSync(path.join(appDir, '.env'), 'utf8'));
    } catch {}
}

let nodeId = '';
try {
    const nc = JSON.parse(fs.readFileSync(nodeConfigPath, 'utf8'));
    nodeId = String(nc?.nodeId || '').trim();
} catch {}
if (!nodeId) {
    const parsed = readNodeConfig(nodeConfigPath);
    if (parsed) nodeId = parsed.nodeId;
}

const childEnv = {
    ...dotEnvVars,
    ...process.env,
    ...(run.env || {}),
    TMPDIR: tmpDir,
    SV_APP_DIR: appDir,
    SV_APP_PROFILE: profile.profile,
};
if (nodeId) childEnv.SV_NODE_ID = nodeId;
if (profile.state?.authDir && nodeId) childEnv.BOT_NODE_MODE = childEnv.BOT_NODE_MODE || '1';

let leaseGuard = null;
let child = null;
let healthTimer = null;
let killTimer = null;
let shuttingDown = false;
let exitCode = 0;
let childSpawnedAt = 0;
let lastHealthOk = false;
let detached = process.platform !== 'win32';

function killChild(signal) {
    if (!child || child.exitCode !== null) return;
    try {
        if (detached) process.kill(-child.pid, signal);
        else child.kill(signal);
    } catch {
        try { child.kill(signal); } catch {}
    }
}

function clearHealthTimer() {
    if (healthTimer) {
        clearInterval(healthTimer);
        healthTimer = null;
    }
}

function finalExit() {
    if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
    }
    clearHealthTimer();
    process.exit(exitCode);
}

function requestShutdown(code, reason) {
    exitCode = Number.isFinite(Number(code)) ? Number(code) : 0;
    if (shuttingDown) return;
    shuttingDown = true;
    if (reason) log(reason);
    clearHealthTimer();
    try { leaseGuard?.stop(); } catch {}
    try { leaseGuard?.setAppConnected(false); } catch {}
    if (!child || child.exitCode !== null || child.signalCode !== null) {
        finalExit();
        return;
    }
    killChild('SIGTERM');
    const grace = Math.max(1000, Number(run.gracefulStopMs) || 10000);
    killTimer = setTimeout(() => {
        killChild('SIGKILL');
        setTimeout(finalExit, 300);
    }, grace);
    try { killTimer.unref?.(); } catch {}
}

function applyConnected(value) {
    const next = !!value;
    lastHealthOk = next;
    try { leaseGuard?.setAppConnected(next); } catch {}
}

async function checkHealth() {
    if (shuttingDown) return;
    if (!child || child.exitCode !== null) {
        applyConnected(false);
        return;
    }
    if (!run.healthUrl) {
        applyConnected(true);
        return;
    }
    try {
        const res = await fetch(run.healthUrl, { signal: AbortSignal.timeout(4000) });
        try { await res.body?.cancel?.(); } catch {}
        applyConnected(res.ok);
    } catch {
        applyConnected(false);
    }
}

function spawnApp() {
    if (shuttingDown) return;
    log('menjalankan aplikasi profil', profile.profile, '| dir', appDir);
    try {
        child = spawn(commandSpec.bin, commandSpec.args, {
            cwd,
            env: childEnv,
            stdio: ['ignore', 'inherit', 'inherit'],
            detached,
        });
    } catch (err) {
        console.error('[app-runner] gagal spawn aplikasi:', safeErr(err));
        exitCode = 1;
        shuttingDown = true;
        try { leaseGuard?.stop(); } catch {}
        finalExit();
        return;
    }
    childSpawnedAt = Date.now();
    child.on('error', (err) => {
        console.error('[app-runner] error proses aplikasi:', safeErr(err));
        applyConnected(false);
        if (!shuttingDown) requestShutdown(1, 'error spawn aplikasi');
    });
    child.on('exit', (code, signal) => {
        if (shuttingDown) {
            finalExit();
            return;
        }
        applyConnected(false);
        const note = signal ? `sinyal ${signal}` : `exit ${code}`;
        log('aplikasi berhenti tak terduga:', note);
        requestShutdown(code && code !== 0 ? code : 1, '');
    });
    applyConnected(!run.healthUrl);
    checkHealth().catch(() => {});
    if (run.healthUrl) {
        const interval = Math.max(1000, Number(run.healthIntervalMs) || 15000);
        clearHealthTimer();
        healthTimer = setInterval(() => { checkHealth().catch(() => {}); }, interval);
        try { healthTimer.unref?.(); } catch {}
    }
}

function handleSignal(sig) {
    requestShutdown(0, `menerima ${sig}; menghentikan aplikasi dengan rapi`);
}

process.on('SIGTERM', () => handleSignal('SIGTERM'));
process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('unhandledRejection', (err) => console.error('[app-runner] unhandledRejection:', safeErr(err)));
process.on('uncaughtException', (err) => console.error('[app-runner] uncaughtException:', safeErr(err)));

async function main() {
    if (!args.noLease) {
        leaseGuard = startLeaseGuard({
            configPath: nodeConfigPath,
            logger: (...a) => console.log(...a),
            onFence: (reason) => {
                requestShutdown(0, `lease dicabut (${reason}); aplikasi dihentikan (self-fence)`);
            },
        });
        try {
            await leaseGuard.waitForLease(15000);
        } catch (err) {
            // Keluar bersih agar systemd tidak restart-loop saat belum ada lease;
            // supervisor akan menyalakan layanan ini setelah lease & config siap.
            try { leaseGuard?.stop(); } catch {}
            log('lease belum valid saat mulai:', safeErr(err));
            process.exit(0);
            return;
        }
    } else {
        log('mode --no-lease: heartbeat/fencing dinonaktifkan (hanya untuk debug lokal)');
    }
    spawnApp();
}

main().catch((err) => {
    console.error('[app-runner] fatal:', safeErr(err));
    process.exit(1);
});
