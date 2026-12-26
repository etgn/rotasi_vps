#!/usr/bin/env node
// ===== cold_supervisor.js — Supervisor cold-standby 4 Instabox (di vps-bot) =====
// - Universal: semua asumsi proyek (nama service primer, runtime files, deps/tools,
//   PostgreSQL, auth, sidecar OpenCode, direktori node) mengikuti profil aplikasi
//   (app_profile.mjs + app_config.json / SV_APP_PROFILE). Default: bot WhatsApp.
// - Lifecycle 4 box lewat REST API: hanya 1 aktif menjalankan layanan primer (default bot-wa), 3 lainnya stop.
// - Rotasi berkala (default 5,5 jam, < 6 jam): siapkan box berikutnya -> snapshot
//   konsisten -> cabut lease & stop bot lama -> snapshot final -> restore ke box
//   baru -> lease baru -> start layanan primer -> verifikasi heartbeat (+ WA bila profil WA).
// - Failover otomatis: heartbeat hilang / box cooldown / mati -> cabut lease,
//   fence box lama, pulihkan snapshot vault terenkripsi terakhir ke box berikut.
// - Snapshot periodik konsisten (~30s, change-detected) ke vault AES-256-GCM.
// - Menulis mirror dashboard (insta_pool_state.json), lease (bot_lease.json),
//   heartbeat dibaca dari bot_heartbeat.json, config node via SSH (mode 600).
// Kunci API Instabox & kunci vault tidak pernah dikirim ke Instabox.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { createInstaboxClient, summarizeMachine } from './sv_instabox_api.js';
import { createVault, sha256Hex } from './sv_vault.js';
import { classifySshFailure } from './insta_pool.js';
import {
    loadAppProfile,
    serializeAppProfile,
    buildRuntimeManifest,
    resolveNodeDir,
    resolveNodeTmpDir,
    usesPostgres,
} from './app_profile.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

export const DEFAULT_NODES = [
    { id: 'vps-insta', sshHost: 'vps-insta', label: 'Instabox 1' },
    { id: 'vps-insta-2', sshHost: 'vps-insta-2', label: 'Instabox 2' },
    { id: 'vps-insta-3', sshHost: 'vps-insta-3', label: 'Instabox 3' },
    { id: 'vps-insta-4', sshHost: 'vps-insta-4', label: 'Instabox 4' },
];

export const STATUS = { AKTIF: 'AKTIF', STANDBY: 'STANDBY', COOLDOWN: 'COOLDOWN', OFFLINE: 'OFFLINE' };
// Semua asumsi per-proyek (nama service, runtime files, deps/tools, direktori state,
// PostgreSQL, auth WhatsApp, sidecar OpenCode) berasal dari profil aplikasi di app_profile.mjs.
const SNAP_MAGIC = Buffer.from('SVSNAP1');
const SNAP_HEADER_LEN = SNAP_MAGIC.length + 12 + 16;
// Bundle SSH local (dari /public/.ssh/config + key existing) yang disalin ke /data/home/.ssh node.
const NODE_SSH_BUNDLE_FILES = ['config', 'id_ed25519', 'id_ed25519.pub', 'known_hosts'];
const NODE_SSH_DIR = '/data/home/.ssh';
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function atomicWriteJson(file, obj, mode = 0o600) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, file);
}

function safeErr(value) {
    return String(value?.message || value || '')
        .replace(/ibk_[A-Za-z0-9._-]+/g, '[redacted]')
        .replace(/[a-f0-9]{32,}/gi, '[redacted]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 220);
}

function parseLastJson(stdout) {
    const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].startsWith('{')) continue;
        try {
            const obj = JSON.parse(lines[i]);
            if (obj && typeof obj === 'object') return obj;
        } catch {}
    }
    return null;
}

function shq(value) {
    return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function createSsh({ sshConfig = '/root/.ssh/config', spawnImpl = spawn, controlDir = '/root/bot_wa/sv_runtime/tmp' } = {}) {
    // Proxy SSH Instabox lambat (~2-4 dtk) untuk setiap koneksi baru; multiplex
    // lewat ControlMaster agar probe/snapshot/transfer cepat dan hemat koneksi.
    try { fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 }); } catch {}
    const common = [
        '-F', sshConfig,
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=8',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
        '-o', 'LogLevel=ERROR',
        '-o', 'ControlMaster=auto',
        '-o', `ControlPath=${path.join(controlDir, 'cm-%C')}`,
        '-o', 'ControlPersist=120',
    ];
    function runProc(bin, args, { input, timeoutMs = 20000 } = {}) {
        return new Promise((resolve) => {
            let child;
            let settled = false;
            let stdout = '';
            let stderr = '';
            let timedOut = false;
            let timer = null;
            let killTimer = null;
            const finish = (code, extra = {}) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (killTimer) clearTimeout(killTimer);
                resolve({ code: typeof code === 'number' ? code : -1, stdout, stderr, timedOut, ...extra });
            };
            try {
                child = spawnImpl(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
            } catch (err) {
                finish(-1, { stderr: String(err?.message || err), spawnError: err });
                return;
            }
            timer = setTimeout(() => {
                timedOut = true;
                try { child.kill('SIGKILL'); } catch {}
                // Jangan biarkan pipe yang menggantung menahan supervisor.
                killTimer = setTimeout(() => finish(-1), 1200);
                try { killTimer.unref?.(); } catch {}
            }, Math.max(100, Number(timeoutMs) || 20000));
            try { timer.unref?.(); } catch {}
            child.stdout?.on('data', (d) => { if (stdout.length < 8 * 1024 * 1024) stdout += String(d); });
            child.stderr?.on('data', (d) => { if (stderr.length < 512 * 1024) stderr += String(d); });
            child.on('error', (err) => {
                finish(-1, { stderr: stderr || String(err?.message || err), spawnError: err });
            });
            child.on('exit', (code, signal) => {
                // 'close' menunggu stdout/stderr EOF; beri jendela singkat bila pipe menggantung.
                if (!killTimer) {
                    killTimer = setTimeout(() => finish(code ?? -1, signal ? { signal } : {}), 1500);
                    try { killTimer.unref?.(); } catch {}
                }
            });
            child.on('close', (code) => finish(code));
            if (input !== undefined && child.stdin) {
                child.stdin.on('error', () => {});
                try { child.stdin.end(input); } catch {}
            } else if (child.stdin) {
                try { child.stdin.end(); } catch {}
            }
        });
    }
    // Proxy SSH Instabox memutus transfer besar (>~64 KiB) secara acak.
    // Transfer aman: potongan 32 KiB base64 per sesi + verifikasi ukuran/sha256.
    const XFER_CHUNK = 32768;
    const XFER_ATTEMPTS = 8;
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    async function remoteStatSha(host, remoteFile) {
        const res = await runProc('ssh', [...common, host, `stat -c %s ${shq(remoteFile)}; sha256sum ${shq(remoteFile)}`], { timeoutMs: 20000 });
        const lines = String(res.stdout || '').trim().split(/\r?\n/).map((s) => s.trim());
        const bytes = Number(lines[0]);
        const sha256 = String(lines[1] || '').split(/\s+/)[0] || '';
        if (res.code !== 0 || !Number.isFinite(bytes) || bytes < 0 || !/^[a-f0-9]{64}$/i.test(sha256)) {
            return { ok: false, res, bytes: 0, sha256: '' };
        }
        return { ok: true, res, bytes, sha256: sha256.toLowerCase() };
    }
    return {
        run(host, command, opts = {}) {
            return runProc('ssh', [...common, host, command], opts);
        },
        async upload(host, localFile, remoteFile, opts = {}) {
            let buffer;
            try { buffer = fs.readFileSync(localFile); } catch (err) {
                return { code: 1, stdout: '', stderr: String(err?.message || err), timedOut: false };
            }
            const total = buffer.length;
            const sha = sha256Hex(buffer);
            const parent = path.posix.dirname(remoteFile);
            const init = await runProc('ssh', [...common, host, `umask 077 && mkdir -p ${shq(parent)} && : > ${shq(remoteFile)} && chmod 600 ${shq(remoteFile)}`], { timeoutMs: 20000 });
            if (init.code !== 0) return init;
            let offset = 0;
            let idx = 0;
            while (offset < total) {
                const count = Math.min(XFER_CHUNK, total - offset);
                const b64 = buffer.subarray(offset, offset + count).toString('base64');
                const target = offset + count;
                let last = null;
                let ok = false;
                const cmd = `base64 -d | dd of=${shq(remoteFile)} bs=${XFER_CHUNK} seek=${idx} conv=notrunc status=none 2>/dev/null; stat -c %s ${shq(remoteFile)}`;
                for (let attempt = 0; attempt < XFER_ATTEMPTS && !ok; attempt++) {
                    last = await runProc('ssh', [...common, host, cmd], { input: b64, timeoutMs: 15000 });
                    const got = Number(String(last.stdout || '').trim().split(/\s+/).pop());
                    if (last.code === 0 && got === target) ok = true;
                    else await sleepMs(120 + attempt * 100);
                }
                if (!ok) {
                    return { code: last?.code || 1, stdout: last?.stdout || '', stderr: last?.stderr || 'upload chunk gagal', timedOut: !!last?.timedOut };
                }
                offset = target;
                idx++;
            }
            const meta = await remoteStatSha(host, remoteFile);
            if (!meta.ok) return { ...meta.res, stderr: meta.res.stderr || 'stat/sha remote gagal' };
            if (meta.bytes !== total || meta.sha256 !== sha) {
                return { code: 1, stdout: meta.res.stdout || '', stderr: 'verifikasi upload gagal', timedOut: !!meta.res.timedOut };
            }
            return { code: 0, stdout: meta.res.stdout || '', stderr: '' };
        },
        async download(host, remoteFile, localFile, opts = {}) {
            const meta = await remoteStatSha(host, remoteFile);
            if (!meta.ok) return meta.res;
            const total = meta.bytes;
            if (opts.expectedBytes !== undefined && Number(opts.expectedBytes) !== total) {
                return { code: 1, stdout: '', stderr: 'ukuran file remote tidak cocok', timedOut: false };
            }
            if (opts.expectedSha && String(opts.expectedSha).toLowerCase() !== meta.sha256) {
                return { code: 1, stdout: '', stderr: 'sha256 file remote tidak cocok', timedOut: false };
            }
            const chunks = [];
            let offset = 0;
            let idx = 0;
            let last = null;
            while (offset < total) {
                const count = Math.min(XFER_CHUNK, total - offset);
                const expectedB64 = Math.ceil(count / 3) * 4;
                const cmd = `dd if=${shq(remoteFile)} bs=${XFER_CHUNK} skip=${idx} count=1 2>/dev/null | base64 -w0`;
                let chunk = null;
                for (let attempt = 0; attempt < XFER_ATTEMPTS && !chunk; attempt++) {
                    last = await runProc('ssh', [...common, host, cmd], { timeoutMs: 15000 });
                    if (last.code === 0) {
                        const b64 = String(last.stdout || '').trim();
                        if (b64.length === expectedB64 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
                            const buf = Buffer.from(b64, 'base64');
                            if (buf.length === count) chunk = buf;
                        }
                    }
                    if (!chunk) await sleepMs(120 + attempt * 100);
                }
                if (!chunk) {
                    return { code: last?.code || 1, stdout: '', stderr: last?.stderr || 'download chunk gagal', timedOut: !!last?.timedOut };
                }
                chunks.push(chunk);
                offset += count;
                idx++;
            }
            const buffer = total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
            const digest = sha256Hex(buffer);
            if (buffer.length !== total || digest !== meta.sha256) {
                return { code: 1, stdout: '', stderr: 'sha256/ukuran snapshot gagal setelah download', timedOut: false };
            }
            try {
                fs.mkdirSync(path.dirname(localFile), { recursive: true, mode: 0o700 });
                fs.writeFileSync(localFile, buffer, { mode: 0o600 });
            } catch (err) {
                return { code: 1, stdout: '', stderr: String(err?.message || err), timedOut: false };
            }
            return { code: 0, stdout: '', stderr: '' };
        },
    };
}

function freshNodeBase(node) {
    return {
        id: node.id,
        sshHost: node.sshHost,
        label: node.label || node.id,
        hostname: '',
        machineName: '',
        machineState: '',
        status: STATUS.STANDBY,
        health: 'standby',
        cooldownUntil: 0,
        lastCheckedAt: 0,
        lastOnlineAt: 0,
        lastError: '',
        workerReady: true,
        svcActive: false,
        uptimeSec: 0,
        runStartedAt: 0,
        maxRunMinutes: 0,
        syncRevision: '',
        lastPulledAt: 0,
        lastPushedAt: 0,
        lastStopAttemptAt: 0,
    };
}

export function createColdSupervisor(options = {}) {
    const nodes = (options.nodes || DEFAULT_NODES).map((n) => ({ ...n }));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const dataDir = options.dataDir || process.env.SV_DATA_DIR || path.join(MODULE_DIR, 'sv_runtime');
    const app = options.appProfile && typeof options.appProfile === 'object'
        ? options.appProfile
        : loadAppProfile({
            dataDir,
            dir: MODULE_DIR,
            configPath: options.appConfigPath || options.appConfigFile || '',
            profileId: options.profileId || '',
        });
    const remoteDir = resolveNodeDir(app, { remoteDir: options.remoteDir || '' });
    const remoteTmpDir = resolveNodeTmpDir(app);
    const primaryService = app.primaryService || 'sv-app';
    const opencodeEnabled = app.sidecar?.opencode === true;
    const docFiles = Array.isArray(app.runtime.docFiles) ? app.runtime.docFiles : [];
    const appConfigPayload = JSON.stringify(serializeAppProfile(app), null, 2) + '\n';
    const appConfigHash = sha256Hex(Buffer.from(appConfigPayload));
    const opencodeDbRemote = options.opencodeDbRemote
        || process.env.SV_OPENCODE_DB_REMOTE
        || path.posix.join(app.state.extraDirs?.insta_state || '/data/home/insta_state', 'opencode', 'data', 'opencode', 'opencode.db');
    const runtimeManifest = buildRuntimeManifest(app, {
        moduleDir: MODULE_DIR,
        runtimeSourceDir: options.runtimeSourceDir || process.env.SV_RUNTIME_SOURCE_DIR || '',
    });
    const runtimeFiles = runtimeManifest.files.slice();
    const runtimeFallbackByRel = new Map(runtimeManifest.entries.map((e) => [e.rel, e.fallbackPath]));
    const runtimeRequired = new Set([...(app.runtime.requiredFiles || []), 'state_snapshot.mjs']);
    const stateFile = options.stateFile || path.join(dataDir, 'cold_supervisor_state.json');
    const poolStateFile = options.poolStateFile || path.join(dataDir, 'insta_pool_state.json');
    const leaseFile = options.leaseFile || path.join(dataDir, 'bot_lease.json');
    const heartbeatFile = options.heartbeatFile || path.join(dataDir, 'bot_heartbeat.json');
    const nodeTokensFile = options.nodeTokensFile || path.join(dataDir, 'node_tokens.json');
    const tunnelUrlFile = options.tunnelUrlFile || path.join(dataDir, 'tunnel_url');
    const tmpDir = options.tmpDir || path.join(dataDir, 'tmp');
    const snapshotInboxDir = options.snapshotInboxDir || path.join(dataDir, 'snapshot_inbox');
    const snapshotOutboxDir = options.snapshotOutboxDir || path.join(dataDir, 'snapshot_outbox');
    const snapshotKeyFile = options.snapshotKeyFile || path.join(dataDir, 'snapshot_key');
    const dashboardUsersFile = options.dashboardUsersFile || path.join(dataDir, 'dashboard_users.json');
    const snapshotViaTunnel = options.snapshotViaTunnel !== false;
    const shiftMs = Math.max(60 * 1000, Number(options.shiftMs ?? process.env.SV_SHIFT_MS ?? 5.5 * 60 * 60 * 1000));
    const snapshotIntervalMs = Math.max(1000, Number(options.snapshotIntervalMs ?? 30000));
    const heartbeatStaleMs = Math.max(2000, Number(options.heartbeatStaleMs ?? 30000));
    const probeIntervalMs = Math.max(1000, Number(options.probeIntervalMs ?? 30000));
    const apiRefreshMs = Math.max(1000, Number(options.apiRefreshMs ?? 60000));
    const tickMs = Math.max(1000, Number(options.tickMs ?? 5000));
    const nodeReadyTimeoutMs = Math.max(0, Number(options.nodeReadyTimeoutMs ?? 120000));
    const readyPollMs = Math.max(1, Number(options.readyPollMs ?? 2000));
    const startTimeoutMs = Math.max(1000, Number(options.startTimeoutMs ?? 180000));
    const startPollMs = Math.max(1, Number(options.startPollMs ?? 1500));
    const botStartTimeoutMs = Math.max(0, Number(options.botStartTimeoutMs ?? 120000));
    const botPollMs = Math.max(1, Number(options.botPollMs ?? 2000));
    const waDownGraceMs = Math.max(1000, Number(options.waDownGraceMs ?? 5 * 60 * 1000));
    const fenceGraceMs = Math.max(0, Number(options.fenceGraceMs ?? 6000));
    const rotationRetryMs = Math.max(1000, Number(options.rotationRetryMs ?? 30000));
    const recoveryRetryMs = Math.max(1000, Number(options.recoveryRetryMs ?? 20000));
    const rollbackShiftMs = Math.max(1000, Number(options.rollbackShiftMs ?? 60000));
    const configRetryMs = Math.max(0, Number(options.configRetryMs ?? 1500));
    const stopTimeoutMs = Math.max(1000, Number(options.stopTimeoutMs ?? 90000));
    const stopPollMs = Math.max(1, Number(options.stopPollMs ?? 1500));
    const sshBundleDir = options.sshBundleDir || path.join(MODULE_DIR, 'ssh_bundle');
    const now = options.now || Date.now;
    const sleep = options.sleep || realSleep;

    let loggerSink = options.logger || ((...args) => console.log(...args));
    const log = (...args) => { try { loggerSink(...args); } catch {} };
    for (const w of runtimeManifest.warnings || []) log('profil runtime:', w);
    log('profil aplikasi:', app.profile, '| service', primaryService, '| nodeDir', remoteDir, '| tmpDir', remoteTmpDir, '| runtime files', runtimeFiles.length, '| opencode', opencodeEnabled ? 'on' : 'off');
    const vault = options.vault || createVault({
        dir: path.join(dataDir, 'vault'),
        keyFile: path.join(dataDir, 'vault', 'vault.key'),
        maxRevisions: Number(options.maxRevisions ?? 12),
        logger: log,
    });
    const api = options.api || createInstaboxClient({
        keysFile: options.keysFile || path.join(dataDir, 'instabox_keys.json'),
        logger: log,
    });
    const ssh = options.ssh || createSsh({ sshConfig: options.sshConfig || '/root/.ssh/config', controlDir: options.sshControlDir || tmpDir });

    let cachedSnapshotKey = null;
    function getSnapshotKey() {
        if (cachedSnapshotKey) return cachedSnapshotKey;
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        if (fs.existsSync(snapshotKeyFile)) {
            const key = Buffer.from(String(fs.readFileSync(snapshotKeyFile, 'utf8')).trim(), 'base64');
            if (key.length !== 32) throw new Error('snapshot_key tidak valid (harus 32 byte base64)');
            try { fs.chmodSync(snapshotKeyFile, 0o600); } catch {}
            cachedSnapshotKey = key;
            return key;
        }
        const key = crypto.randomBytes(32);
        const tmp = `${snapshotKeyFile}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
        fs.writeFileSync(tmp, key.toString('base64') + '\n', { mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch {}
        fs.renameSync(tmp, snapshotKeyFile);
        cachedSnapshotKey = key;
        log('snapshot_key dibuat (mode 600)');
        return key;
    }
    function encryptSnapshotBlob(plain) {
        const key = getSnapshotKey();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
        const tag = cipher.getAuthTag();
        return Buffer.concat([SNAP_MAGIC, iv, tag, ct]);
    }
    function decryptSnapshotBlob(blob) {
        if (!Buffer.isBuffer(blob) || blob.length < SNAP_HEADER_LEN || !blob.subarray(0, SNAP_MAGIC.length).equals(SNAP_MAGIC)) {
            throw new Error('format snapshot terenkripsi tidak valid');
        }
        const key = getSnapshotKey();
        const iv = blob.subarray(SNAP_MAGIC.length, SNAP_MAGIC.length + 12);
        const tag = blob.subarray(SNAP_MAGIC.length + 12, SNAP_HEADER_LEN);
        const ct = blob.subarray(SNAP_HEADER_LEN);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]);
    }

    function freshState() {
        return {
            version: 1,
            activeId: null,
            leaseId: '',
            epoch: 0,
            leaseIssuedAt: 0,
            shiftStartedAt: 0,
            shiftEndsAt: 0,
            shiftTargetEndsAt: 0,
            needsRecovery: true,
            recovery: null,
            rotation: null,
            rotationRetryAt: 0,
            draining: null,
            lastHandover: null,
            lastSnapshot: null,
            lastSnapshotAttemptAt: 0,
            lastApiRefreshAt: 0,
            lastProbeAt: 0,
            activeIssue: null,
            activeWaDownSince: 0,
            retryAfter: 0,
            pushedConfigKey: '',
            opencodeLeaseKey: '',
            opencodeLeaseAttemptAt: 0,
            nodes: Object.fromEntries(nodes.map((n) => [n.id, freshNodeBase(n)])),
            updatedAt: 0,
        };
    }

    function loadState() {
        const base = freshState();
        try {
            const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            if (!raw || typeof raw !== 'object') return base;
            const st = { ...base, ...raw };
            st.nodes = { ...base.nodes };
            for (const n of nodes) {
                const old = raw.nodes?.[n.id];
                st.nodes[n.id] = old && typeof old === 'object' ? { ...freshNodeBase(n), ...old } : freshNodeBase(n);
            }
            st.epoch = Math.max(0, Number(st.epoch) || 0);
            st.shiftTargetEndsAt = Number(raw.shiftTargetEndsAt) || Number(raw.shiftEndsAt) || 0;
            st.rotation = null;
            st.draining = null;
            st.rotationRetryAt = 0;
            st.pushedConfigKey = '';
            st.activeIssue = null;
            st.lastApiRefreshAt = 0;
            st.lastProbeAt = 0;
            st.lastSnapshotAttemptAt = 0;
            st.retryAfter = 0;
            if (st.activeId && (!nodeById.has(st.activeId) || !st.leaseId)) {
                st.activeId = null;
                st.leaseId = '';
                st.needsRecovery = true;
            }
            if (!st.activeId) st.needsRecovery = true;
            return st;
        } catch {
            return base;
        }
    }

    let state = loadState();
    let bootedAt = now();
    let running = false;
    let timer = null;
    let lastAppConfigSyncAt = 0;

    function leaseDoc() {
        return {
            version: 1,
            activeId: state.activeId || null,
            leaseId: state.leaseId || '',
            epoch: state.epoch || 0,
            issuedAt: state.leaseIssuedAt || 0,
            shiftStartedAt: state.shiftStartedAt || 0,
            shiftEndsAt: state.shiftEndsAt || 0,
            updatedAt: now(),
        };
    }

    function buildPoolState() {
        const outNodes = {};
        for (const n of nodes) {
            const ns = state.nodes[n.id] || freshNodeBase(n);
            outNodes[n.id] = {
                id: n.id,
                sshHost: n.sshHost,
                label: n.label || n.id,
                hostname: ns.hostname || ns.machineName || '',
                health: ns.health || 'standby',
                status: ns.status || STATUS.STANDBY,
                lastCheckedAt: ns.lastCheckedAt || 0,
                lastOnlineAt: ns.lastOnlineAt || 0,
                cooldownUntil: ns.cooldownUntil || 0,
                uptimeSec: ns.uptimeSec || 0,
                svcActive: ns.svcActive === true,
                workerReady: ns.workerReady !== false,
                lastError: ns.lastError || '',
                syncRevision: ns.syncRevision || '',
                lastPulledAt: ns.lastPulledAt || 0,
                lastPushedAt: ns.lastPushedAt || 0,
            };
        }
        return {
            version: 2,
            activeId: state.activeId || null,
            draining: state.draining || null,
            shiftStartedAt: state.shiftStartedAt || 0,
            shiftEndsAt: state.shiftEndsAt || 0,
            prep: state.rotation?.targetId ? { candidateId: state.rotation.targetId, ready: !!state.rotation.ready, startedAt: state.rotation.startedAt || 0 } : null,
            lastHandover: state.lastHandover || null,
            overlapWaiting: false,
            nodes: outNodes,
            sync: {
                mode: 'vault',
                revision: state.lastSnapshot?.sha256 ? String(state.lastSnapshot.sha256).slice(0, 12) : '',
                lastPullAt: state.lastSnapshot?.at || 0,
                lastPushedAt: state.lastSnapshot?.at || 0,
                lastError: '',
            },
            config: {
                shiftMs,
                overlapMs: 0,
                snapshotIntervalMs,
                heartbeatStaleMs,
                probeIntervalMs,
                mode: 'cold-standby',
            },
            updatedAt: now(),
        };
    }

    function saveState() {
        state.updatedAt = now();
        atomicWriteJson(stateFile, state);
        atomicWriteJson(poolStateFile, buildPoolState());
        atomicWriteJson(leaseFile, leaseDoc());
    }

    function readNodeTokens() {
        try {
            const raw = JSON.parse(fs.readFileSync(nodeTokensFile, 'utf8'));
            return raw && typeof raw === 'object' ? raw : {};
        } catch {
            return {};
        }
    }

    function readTunnelUrl() {
        try {
            const url = fs.readFileSync(tunnelUrlFile, 'utf8').trim().replace(/\/+$/, '');
            return /^https:\/\/[a-z0-9.-]+/i.test(url) ? url : '';
        } catch {
            return '';
        }
    }

    function readHeartbeat(nodeId) {
        try {
            const raw = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8'));
            const hb = raw?.nodes?.[nodeId];
            return hb && typeof hb === 'object' ? hb : null;
        } catch {
            return null;
        }
    }

    function cooldownWake(err) {
        if (Number(err?.retryAfterSeconds) > 0) return now() + Number(err.retryAfterSeconds) * 1000;
        const m = String(err?.message || '').match(/\d{4}-\d\d-\d\dT[0-9:.]+Z/);
        if (m) {
            const ts = Date.parse(m[0]);
            if (Number.isFinite(ts) && ts > now()) return ts;
        }
        return now() + 5 * 60 * 1000;
    }

    function markNodeCooldown(nodeId, wakeAt, reason = 'cooldown') {
        const ns = state.nodes[nodeId];
        if (!ns) return;
        const wake = Math.max(Number(wakeAt) || 0, now() + 1000);
        ns.cooldownUntil = wake;
        ns.status = STATUS.COOLDOWN;
        ns.health = 'cooldown';
        ns.lastError = String(reason || 'cooldown').slice(0, 160);
        ns.svcActive = false;
    }

    function applyMachineSummary(nodeId, sum) {
        const ns = state.nodes[nodeId];
        if (!ns || !sum) return;
        ns.machineState = String(sum.state || '');
        ns.machineName = sum.name || ns.machineName || '';
        ns.runStartedAt = Number(sum.runStartedAt) || 0;
        ns.maxRunMinutes = Number(sum.maxRunMinutes) || 0;
        ns.lastCheckedAt = now();
        const t = now();
        const cd = Number(sum.cooldownUntil) || 0;
        if (cd > t && (sum.state === 'paused' || sum.ready === false)) {
            ns.cooldownUntil = cd;
            ns.status = STATUS.COOLDOWN;
            ns.health = 'cooldown';
            ns.lastError = 'cooldown';
            return;
        }
        if (ns.cooldownUntil && ns.cooldownUntil <= t) {
            ns.cooldownUntil = 0;
            if (ns.status === STATUS.COOLDOWN) {
                ns.status = state.activeId === nodeId ? STATUS.AKTIF : STATUS.STANDBY;
                ns.health = state.activeId === nodeId ? 'online' : 'standby';
                ns.lastError = '';
            }
        }
        if (ns.status !== STATUS.COOLDOWN) {
            if (state.activeId === nodeId) {
                ns.status = STATUS.AKTIF;
            } else {
                ns.status = STATUS.STANDBY;
                ns.health = 'standby';
            }
        }
        if (sum.lastError?.message) ns.lastError = String(sum.lastError.message).slice(0, 160);
    }

    function updateShiftLimits() {
        if (!state.activeId) return;
        const ns = state.nodes[state.activeId];
        if (!ns || ns.machineState !== 'running' || !ns.runStartedAt || !ns.maxRunMinutes) return;
        if (!state.shiftTargetEndsAt) state.shiftTargetEndsAt = state.shiftEndsAt || 0;
        const target = state.shiftTargetEndsAt || state.shiftEndsAt || 0;
        if (!target) return;
        // Free Plan memperpanjang maxRunMinutes saat tersisa 5 menit; sisakan margin
        // 3 menit agar refresh API (60 dtk) sempat melihat perpanjangan sebelum rotasi,
        // namun tetap aman bila tidak ada perpanjangan (handover ~40-60 dtk).
        const hardCap = ns.runStartedAt + Math.min(ns.maxRunMinutes, 480) * 60000 - 3 * 60000;
        const eff = Math.min(target, hardCap);
        if (eff !== state.shiftEndsAt) {
            const kind = eff < (state.shiftEndsAt || 0) ? 'dipercepat' : 'diperpanjang';
            log('shift', kind, 'mengikuti batas max-run', state.activeId, '->', new Date(eff).toISOString());
            state.shiftEndsAt = eff;
        }
    }

    async function refreshAllMachines() {
        for (const node of nodes) {
            const ns = state.nodes[node.id];
            try {
                const raw = await api.getMachine(node.id);
                const sum = summarizeMachine(raw);
                if (sum) applyMachineSummary(node.id, sum);
            } catch (err) {
                ns.lastCheckedAt = now();
                if (err?.kind === 'cooldown') {
                    markNodeCooldown(node.id, cooldownWake(err));
                } else {
                    ns.lastError = safeErr(err);
                }
            }
        }
        state.lastApiRefreshAt = now();
        if (state.activeId) {
            updateShiftLimits();
            const ans = state.nodes[state.activeId];
            if (ans && (ans.status === STATUS.COOLDOWN && ans.cooldownUntil > now())) {
                state.activeIssue = { kind: 'cooldown', wakeAt: ans.cooldownUntil, reason: 'mesin cooldown', at: now() };
            } else if (ans && ans.machineState && ans.machineState !== 'running') {
                state.activeIssue = { kind: ans.machineState === 'paused' ? 'cooldown' : 'offline', wakeAt: ans.cooldownUntil || 0, reason: `mesin ${ans.machineState}`, at: now() };
            } else if (ans && ans.machineState === 'running') {
                state.activeIssue = null;
            }
        }
        saveState();
    }

    function classifySshRes(res) {
        const cls = classifySshFailure(res?.stderr || '', res?.code, { stdout: res?.stdout, timedOut: res?.timedOut });
        if (cls) return cls;
        if (res?.timedOut) return { kind: 'offline', message: 'ssh timeout' };
        return null;
    }

    async function probeNodeSsh(nodeId) {
        const node = nodeById.get(nodeId);
        const ns = state.nodes[nodeId];
        if (!node || !ns) return { ok: false, kind: 'config', error: 'node tidak dikenal' };
        const cmd = `cd ${shq(remoteDir)} && hostname && printf 'SVC:%s\\n' "$(sudo -n systemctl is-active ${shq(primaryService)} 2>/dev/null || true)" && printf 'UPTIME:%s\\n' "$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)"`;
        const res = await ssh.run(node.sshHost, cmd, { timeoutMs: 10000 });
        if (res.code === 0) {
            const lines = String(res.stdout || '').split(/\r?\n/).map((l) => l.trim());
            const hostname = lines[0] || ns.hostname || '';
            const svc = (lines.find((l) => l.startsWith('SVC:')) || '').slice(4);
            const uptime = Number((lines.find((l) => l.startsWith('UPTIME:')) || '').slice(7)) || 0;
            ns.hostname = hostname;
            ns.svcActive = svc === 'active';
            ns.lastOnlineAt = now();
            ns.lastCheckedAt = now();
            if (uptime > 0) ns.uptimeSec = uptime;
            return { ok: true, hostname, svcActive: ns.svcActive, uptimeSec: uptime };
        }
        const cls = classifySshRes(res);
        if (cls?.kind === 'cooldown') {
            return { ok: false, kind: 'cooldown', wakeAt: cls.wakeAt || 0, error: 'cooldown' };
        }
        return { ok: false, kind: 'offline', error: safeErr(res.stderr || cls?.message || `exit ${res.code}`) };
    }

    const DEP_ALIASES = {
        'better-sqlite3': 'betterSqlite3',
        '@whiskeysockets/baileys': 'baileys',
        sharp: 'sharp',
        dotenv: 'dotenv',
    };

    function workerReadyOf(info) {
        if (!info || info.ok !== true) return { ok: false, error: 'info tidak valid' };
        if (info.profile && app.profile && info.profile !== app.profile) {
            return { ok: false, error: `profil node ${info.profile} tidak cocok dengan ${app.profile}` };
        }
        if (!info.dirWritable) return { ok: false, error: 'direktori aplikasi tidak writable' };
        if (!info.tmpWritable) return { ok: false, error: 'TMPDIR tidak writable' };
        const d = info.deps || {};
        const packages = info.packages || {};
        for (const pkg of app.checks.deps || []) {
            const alias = DEP_ALIASES[pkg] || pkg;
            if (!d[alias] && packages[pkg] !== true) return { ok: false, error: `dependensi npm ${pkg} belum lengkap` };
        }
        const tools = info.tools || {};
        for (const t of app.checks.requiredTools || []) {
            if (!tools[t]) return { ok: false, error: `tool ${t} belum tersedia` };
        }
        return { ok: true };
    }

    async function fetchRemoteInfo(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) return { ok: false, kind: 'config', error: 'node tidak dikenal' };
        const cmd = `cd ${shq(remoteDir)} && TMPDIR=${shq(remoteTmpDir)} node ${shq(`${remoteDir}/state_snapshot.mjs`)} info --dir ${shq(remoteDir)}`;
        const res = await ssh.run(node.sshHost, cmd, { timeoutMs: 15000 });
        const info = parseLastJson(res.stdout);
        if (res.code === 0 && info && info.ok === true) return { ok: true, info };
        const cls = classifySshRes(res);
        if (cls?.kind === 'cooldown') return { ok: false, kind: 'cooldown', wakeAt: cls.wakeAt || 0, error: 'cooldown' };
        return { ok: false, kind: 'offline', error: safeErr(info?.error || res.stderr || `exit ${res.code}`) };
    }

    async function verifyNodeReady(nodeId, { requireState = false } = {}) {
        const r = await fetchRemoteInfo(nodeId);
        if (!r.ok) return r;
        const wr = workerReadyOf(r.info);
        const ns = state.nodes[nodeId];
        if (ns) {
            if (r.info.host) ns.hostname = r.info.host;
            ns.workerReady = wr.ok;
            ns.lastCheckedAt = now();
        }
        if (!wr.ok) return { ok: false, kind: 'error', error: wr.error, info: r.info };
        if (requireState) {
            const pg = r.info.postgres || {};
            const env = r.info.env || {};
            const auth = r.info.auth || {};
            const st = r.info.state || {};
            if (usesPostgres(app) && !pg.connected) return { ok: false, kind: 'error', error: 'koneksi PostgreSQL gagal', info: r.info };
            if ((app.state.requiredFiles || []).includes('.env') && !env.exists) return { ok: false, kind: 'error', error: '.env belum ada', info: r.info };
            if (app.state.authDir && app.state.requireAuthCreds && !auth.credsValid) return { ok: false, kind: 'error', error: 'auth creds.json belum valid', info: r.info };
            if (st.requiredOk === false) {
                const missing = Array.isArray(st.missing) && st.missing.length ? st.missing.join(', ') : 'state wajib';
                return { ok: false, kind: 'error', error: `state wajib hilang: ${missing}`, info: r.info };
            }
        }
        return { ok: true, info: r.info };
    }

    async function readRemoteRuntimeHashes(node, rels) {
        const hashes = new Map();
        if (!rels || !rels.length) return hashes;
        const relList = rels.map((rel) => shq(rel)).join(' ');
        const res = await ssh.run(node.sshHost, `cd ${shq(remoteDir)} && sha256sum ${relList} 2>/dev/null || true`, { timeoutMs: 20000 });
        for (const line of String(res.stdout || '').split(/\r?\n/)) {
            const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
            if (m) hashes.set(m[2].trim(), m[1].toLowerCase());
        }
        return hashes;
    }

    async function cleanupNodeDocs(node, nodeId) {
        // Dokumen .md hanya kanonik di vps-bot; hapus salinan lama di node worker.
        if (!docFiles.length) return;
        try {
            const clean = await ssh.run(
                node.sshHost,
                `cd ${shq(remoteDir)} && for f in ${docFiles.map(shq).join(' ')}; do if [ -e "$f" ]; then rm -f -- "$f" && printf '%s\\n' "$f"; fi; done`,
                { timeoutMs: 15000 }
            );
            if (clean && clean.code === 0) {
                const removed = String(clean.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
                if (removed.length) log('dokumen node dihapus (hanya disimpan di vps-bot):', nodeId, removed.join(', '));
            } else {
                log('peringatan bersih-bersih dokumen node gagal:', nodeId, safeErr(clean?.stderr || `exit ${clean?.code}`));
            }
        } catch (err) {
            log('peringatan bersih-bersih dokumen node gagal:', nodeId, safeErr(err));
        }
    }

    // Sinkronkan app_config.json ternormalisasi ke node agar state_snapshot/app_runner
    // di node memakai profil yang sama dengan supervisor (tanpa secret; gunakan .env).
    // Selalu dikirim (bukan hanya profil non-default) agar perpindahan profil di node
    // lama tidak menyisakan config basi.
    async function syncNodeAppConfig(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        try {
            const res = await ssh.run(node.sshHost, `sha256sum ${shq(`${remoteDir}/app_config.json`)} 2>/dev/null || true`, { timeoutMs: 10000 });
            const cur = String(res.stdout || '').trim().split(/\s+/)[0].toLowerCase();
            if (cur === appConfigHash) return false;
        } catch {}
        const tmpPath = `${remoteDir}/app_config.json.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
        const dstPath = `${remoteDir}/app_config.json`;
        const cmd = `umask 077 && mkdir -p ${shq(remoteDir)} && cat > ${shq(tmpPath)} && chmod 600 ${shq(tmpPath)} && mv ${shq(tmpPath)} ${shq(dstPath)}`;
        const res = await ssh.run(node.sshHost, cmd, { input: appConfigPayload, timeoutMs: 15000 });
        if (res.code !== 0) throw new Error(`sync app_config.json gagal: ${safeErr(res.stderr || `exit ${res.code}`)}`);
        log('app_config.json node diperbarui:', nodeId, '| profil', app.profile);
        return true;
    }

    // Sinkronkan file runtime (kode, bukan bot.db/state) dari node aktif (pemegang lease)
    // ke node tujuan sebelum extract snapshot / start / cutover rotasi.
    // vps-bot hanya fallback bila tidak ada node aktif (recovery/bootstrap) atau file opsional
    // tidak ada di node aktif. Upload hanya bila sha256 berbeda.
    async function syncNodeRuntimeFiles(nodeId, opts = {}) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const activeId = opts.sourceNodeId || state.activeId;
        const sourceId = (activeId && activeId !== nodeId && nodeById.has(activeId)) ? activeId : '';
        const sourceNode = sourceId ? nodeById.get(sourceId) : null;
        const sourceHashes = sourceNode ? await readRemoteRuntimeHashes(sourceNode, runtimeFiles) : null;
        let sourceLabel = sourceId ? `node aktif ${sourceId}` : 'vps-bot (fallback)';
        const items = [];
        let fallbackUsed = 0;
        for (const rel of runtimeFiles) {
            const required = runtimeRequired.has(rel);
            const srcSha = sourceHashes ? sourceHashes.get(rel) : '';
            if (srcSha) {
                items.push({ rel, sha: srcSha, localPath: '', fromSource: true });
                continue;
            }
            if (sourceId && required) {
                throw new Error(`file runtime wajib hilang di node aktif ${sourceId}: ${rel}`);
            }
            const fallbackPath = runtimeFallbackByRel.get(rel) || path.join(MODULE_DIR, rel);
            if (fs.existsSync(fallbackPath)) {
                items.push({ rel, sha: sha256Hex(fs.readFileSync(fallbackPath)), localPath: fallbackPath, fromSource: false });
                if (sourceId) {
                    fallbackUsed++;
                    log('runtime sumber aktif tidak punya', rel, 'di', sourceId, '→ pakai salinan vps-bot');
                }
            } else if (required) {
                throw new Error(`file runtime sumber hilang: ${rel}`);
            }
        }
        if (!items.length) {
            await syncNodeAppConfig(nodeId);
            return [];
        }
        const targetHashes = await readRemoteRuntimeHashes(node, items.map((it) => it.rel));
        let changed = items.filter((it) => targetHashes.get(it.rel) !== it.sha);
        const needPull = changed.filter((it) => it.fromSource);
        if (needPull.length) {
            const stageDir = path.join(dataDir, 'runtime_sync', sourceId);
            fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
            for (const it of needPull) {
                const staged = path.join(stageDir, it.rel);
                fs.mkdirSync(path.dirname(staged), { recursive: true, mode: 0o700 });
                let dl = null;
                for (let attempt = 0; attempt < 2; attempt++) {
                    dl = await ssh.download(sourceNode.sshHost, `${remoteDir}/${it.rel}`, staged, { timeoutMs: 120000, expectedSha: it.sha });
                    if (dl && dl.code === 0) break;
                    if (attempt === 0) await sleep(250);
                }
                if (dl && dl.code === 0) {
                    it.localPath = staged;
                    continue;
                }
                const required = runtimeRequired.has(it.rel);
                const fallbackPath = runtimeFallbackByRel.get(it.rel) || path.join(MODULE_DIR, it.rel);
                if (!required && fs.existsSync(fallbackPath)) {
                    it.localPath = fallbackPath;
                    it.sha = sha256Hex(fs.readFileSync(fallbackPath));
                    it.fromSource = false;
                    fallbackUsed++;
                    log('peringatan: gagal ambil', it.rel, 'dari', sourceId, '→ pakai fallback vps-bot');
                } else {
                    throw new Error(`download ${it.rel} dari ${sourceId} gagal: ${safeErr(dl?.stderr || `exit ${dl?.code}`)}`);
                }
            }
            changed = items.filter((it) => targetHashes.get(it.rel) !== it.sha);
        }
        if (fallbackUsed && sourceId) sourceLabel += ` (+${fallbackUsed} fallback vps-bot)`;
        for (const it of changed) {
            const token = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
            const tmpRemote = `${remoteDir}/.${path.posix.basename(it.rel)}.sync-${token}`;
            const dstRemote = `${remoteDir}/${it.rel}`;
            const up = await ssh.upload(node.sshHost, it.localPath, tmpRemote, { timeoutMs: 120000 });
            if (!up || up.code !== 0) {
                throw new Error(`upload ${it.rel} gagal: ${safeErr(up?.stderr || `exit ${up?.code}`)}`);
            }
            const dstDir = path.posix.dirname(dstRemote);
            const mv = await ssh.run(node.sshHost, `mkdir -p ${shq(dstDir)} && chmod 600 ${shq(tmpRemote)} && mv ${shq(tmpRemote)} ${shq(dstRemote)}`, { timeoutMs: 15000 });
            if (mv.code !== 0) {
                try { await ssh.run(node.sshHost, `rm -f ${shq(tmpRemote)}`, { timeoutMs: 8000 }); } catch {}
                throw new Error(`pasang ${it.rel} gagal: ${safeErr(mv.stderr || `exit ${mv.code}`)}`);
            }
            log('runtime node diperbarui:', nodeId, it.rel, '←', sourceLabel);
        }
        await cleanupNodeDocs(node, nodeId);
        await syncNodeAppConfig(nodeId);
        if (changed.length) log('runtime node sinkron:', sourceId || 'vps-bot', '→', nodeId, `(${changed.length} file, sumber ${sourceLabel})`);
        return changed.map((it) => it.rel);
    }

    // Verifikasi seluruh file runtime node aktif dan node tujuan identik sebelum cutover rotasi.
    async function verifyRuntimeMirror(sourceId, targetId) {
        const sourceNode = nodeById.get(sourceId);
        const targetNode = nodeById.get(targetId);
        if (!sourceNode || !targetNode) throw new Error('node verifikasi runtime tidak dikenal');
        const sourceHashes = await readRemoteRuntimeHashes(sourceNode, runtimeFiles);
        const targetHashes = await readRemoteRuntimeHashes(targetNode, runtimeFiles);
        const missingSource = [];
        const mismatched = [];
        for (const rel of runtimeFiles) {
            const srcSha = sourceHashes.get(rel);
            if (!srcSha) { missingSource.push(rel); continue; }
            if (targetHashes.get(rel) !== srcSha) mismatched.push(rel);
        }
        return { ok: missingSource.length === 0 && mismatched.length === 0, missingSource, mismatched };
    }

    // Salin bundle SSH existing (config + key lokal + known_hosts) ke /data/home/.ssh node.
    // Isi key tidak pernah dilog; hanya nama file yang diubah yang dicatat.
    async function syncNodeSshBundle(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const files = [];
        for (const name of NODE_SSH_BUNDLE_FILES) {
            const localPath = path.join(sshBundleDir, name);
            if (!fs.existsSync(localPath)) {
                if (name === 'id_ed25519.pub') continue;
                throw new Error(`bundle SSH sumber hilang: ${name}`);
            }
            files.push({ name, localPath, sha: sha256Hex(fs.readFileSync(localPath)) });
        }
        if (!files.length) throw new Error('bundle SSH kosong');
        const remotePaths = files.map((it) => shq(`${NODE_SSH_DIR}/${it.name}`)).join(' ');
        const res = await ssh.run(node.sshHost, `umask 077; mkdir -p ${shq(NODE_SSH_DIR)} && chmod 700 ${shq(NODE_SSH_DIR)}; sha256sum ${remotePaths} 2>/dev/null || true`, { timeoutMs: 20000 });
        const remoteHashes = new Map();
        for (const line of String(res.stdout || '').split(/\r?\n/)) {
            const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
            if (m) remoteHashes.set(m[2].trim(), m[1].toLowerCase());
        }
        const changed = files.filter((it) => remoteHashes.get(`${NODE_SSH_DIR}/${it.name}`) !== it.sha);
        for (const it of changed) {
            const dst = `${NODE_SSH_DIR}/${it.name}`;
            const up = await ssh.upload(node.sshHost, it.localPath, dst, { timeoutMs: 30000 });
            if (!up || up.code !== 0) {
                throw new Error(`upload bundle SSH ${it.name} gagal: ${safeErr(up?.stderr || `exit ${up?.code}`)}`);
            }
        }
        const mode = await ssh.run(node.sshHost, `chmod 700 ${shq(NODE_SSH_DIR)} && chmod 600 ${files.map((it) => shq(`${NODE_SSH_DIR}/${it.name}`)).join(' ')}`, { timeoutMs: 12000 });
        if (mode.code !== 0) throw new Error(`chmod bundle SSH gagal: ${safeErr(mode.stderr || `exit ${mode.code}`)}`);
        if (changed.length) log('bundle SSH node diperbarui:', nodeId, changed.map((it) => it.name).join(', '));
        return changed.map((it) => it.name);
    }

    async function installOpencodeUnitOnNode(nodeId) {
        if (!opencodeEnabled) return;
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const unitRemote = `${remoteDir}/opencode-web.service`;
        const cmd = `if ! sudo -n cmp -s ${shq(unitRemote)} /etc/systemd/system/opencode-web.service 2>/dev/null; then sudo -n install -m 644 ${shq(unitRemote)} /etc/systemd/system/opencode-web.service && sudo -n systemctl daemon-reload; fi; sudo -n systemctl disable opencode-web >/dev/null 2>&1 || true`;
        const res = await ssh.run(node.sshHost, cmd, { timeoutMs: 20000 });
        if (res.code !== 0) throw new Error(`install opencode-web.service gagal: ${safeErr(res.stderr || `exit ${res.code}`)}`);
    }

    async function stopOpencodeOnNode(nodeId) {
        if (!opencodeEnabled) return true;
        const node = nodeById.get(nodeId);
        if (!node) return false;
        try {
            const res = await ssh.run(node.sshHost, `sudo -n systemctl stop opencode-web >/dev/null 2>&1 || true; sudo -n systemctl is-active opencode-web 2>/dev/null || true`, { timeoutMs: 30000 });
            if (res.code !== 0) return false;
            const last = String(res.stdout || '').trim().split(/\r?\n/).pop() || '';
            return last !== 'active' && last !== 'activating' && last !== 'deactivating';
        } catch {
            return false;
        }
    }

    async function checkpointOpencodeOnNode(nodeId) {
        if (!opencodeEnabled) return { ok: true, skipped: true };
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const script = `const fs=require("fs");const p=${JSON.stringify(opencodeDbRemote)};if(!fs.existsSync(p)){console.log(JSON.stringify({ok:true,skipped:true}));process.exit(0);}const D=require(process.cwd()+"/node_modules/better-sqlite3");const db=new D(p);try{db.pragma("busy_timeout = 5000");const r=db.pragma("wal_checkpoint(TRUNCATE)");console.log(JSON.stringify({ok:true,result:r}));}catch(e){console.log(JSON.stringify({ok:false,error:String((e&&e.message)||e)}));process.exitCode=1;}finally{try{db.close();}catch{}}`;
        const res = await ssh.run(node.sshHost, `cd ${shq(remoteDir)} && node -e ${shq(script)}`, { timeoutMs: 20000 });
        const out = parseLastJson(res.stdout);
        if (res.code !== 0 || !out || out.ok !== true) {
            throw new Error(`checkpoint DB OpenCode gagal: ${safeErr(out?.error || res.stderr || `exit ${res.code}`)}`);
        }
        return out;
    }

    async function startOpencodeOnNode(nodeId) {
        if (!opencodeEnabled) return { ok: true, skipped: true };
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const waitScript = `(async()=>{for(let i=0;i<80;i++){try{const r=await fetch("http://127.0.0.1:4096/global/health",{signal:AbortSignal.timeout(2500)});if(r.ok){const txt=await r.text();let j=null;try{j=JSON.parse(txt);}catch{}if(j&&j.healthy===true){console.log(JSON.stringify({ok:true,version:j.version||""}));process.exit(0);}if(!j&&/<html/i.test(txt)){const r2=await fetch("http://127.0.0.1:4096/",{signal:AbortSignal.timeout(2500)});if(r2.ok){console.log(JSON.stringify({ok:true,version:"v2-http"}));process.exit(0);}}}}catch{}await new Promise(r=>setTimeout(r,1000));}console.log(JSON.stringify({ok:false,error:"health_timeout"}));process.exit(1);})()`;
        const cmd = `sudo -n systemctl reset-failed opencode-web >/dev/null 2>&1 || true; if ! sudo -n systemctl start opencode-web; then echo '{"ok":false,"error":"systemctl_start_failed"}'; exit 1; fi; node -e ${shq(waitScript)}`;
        const res = await ssh.run(node.sshHost, cmd, { timeoutMs: 120000 });
        const out = parseLastJson(res.stdout);
        if (res.code !== 0 || !out || out.ok !== true) {
            throw new Error(`start opencode-web gagal: ${safeErr(out?.error || res.stderr || `exit ${res.code}`)}`);
        }
        return out;
    }

    async function writeNodeConfigFile(node, cfg) {
        const tmpPath = `${remoteDir}/node_config.json.tmp`;
        const dstPath = `${remoteDir}/node_config.json`;
        const cmd = `umask 077 && mkdir -p ${shq(remoteDir)} && cat > ${shq(tmpPath)} && chmod 600 ${shq(tmpPath)} && mv ${shq(tmpPath)} ${shq(dstPath)}`;
        return ssh.run(node.sshHost, cmd, { input: JSON.stringify(cfg, null, 2) + '\n', timeoutMs: 15000 });
    }

    async function pushNodeConfig(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        if (state.activeId !== nodeId || !state.leaseId) throw new Error('tidak ada lease aktif untuk node ini');
        const tunnelUrl = readTunnelUrl();
        if (!tunnelUrl) throw new Error('tunnel_url belum tersedia');
        const token = readNodeTokens()[nodeId];
        if (typeof token !== 'string' || token.trim().length < 16) throw new Error('node token belum tersedia');
        const key = getSnapshotKey();
        const cfg = {
            version: 1,
            nodeId,
            nodeLabel: node.label || nodeId,
            nodeToken: token.trim(),
            tunnelUrl,
            snapshotKey: key.toString('base64'),
            leaseId: state.leaseId,
            epoch: state.epoch,
            heartbeatIntervalMs: 5000,
            leaseGraceMs: 45000,
            appProfile: app.profile,
            updatedAt: now(),
        };
        const res = await writeNodeConfigFile(node, cfg);
        if (res.code !== 0) throw new Error('gagal menulis node_config: ' + safeErr(res.stderr || `exit ${res.code}`));
        state.pushedConfigKey = `${nodeId}|${state.leaseId}|${state.epoch}|${tunnelUrl}|${key.toString('hex').slice(0, 8)}`;
        saveState();
    }

    async function pushTransferConfig(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const tunnelUrl = readTunnelUrl();
        if (!tunnelUrl) throw new Error('tunnel_url belum tersedia');
        const token = readNodeTokens()[nodeId];
        if (typeof token !== 'string' || token.trim().length < 16) throw new Error('node token belum tersedia');
        const key = getSnapshotKey();
        const cfg = {
            version: 1,
            nodeId,
            nodeLabel: node.label || nodeId,
            nodeToken: token.trim(),
            tunnelUrl,
            snapshotKey: key.toString('base64'),
            leaseId: '',
            epoch: 0,
            heartbeatIntervalMs: 5000,
            leaseGraceMs: 45000,
            transferOnly: true,
            updatedAt: now(),
        };
        const res = await writeNodeConfigFile(node, cfg);
        if (res.code !== 0) throw new Error('gagal menulis config transfer: ' + safeErr(res.stderr || `exit ${res.code}`));
    }

    async function pushNodeConfigRetry(nodeId, attempts = 4) {
        if (state.activeId !== nodeId || !state.leaseId) return false;
        const token = readNodeTokens()[nodeId];
        if (typeof token !== 'string' || token.trim().length < 16) {
            log('config node: node token belum tersedia untuk', nodeId);
            return false;
        }
        if (!readTunnelUrl()) {
            log('config node: menunggu tunnel_url tersedia');
            return false;
        }
        let last = '';
        for (let i = 0; i < attempts; i++) {
            try {
                await pushNodeConfig(nodeId);
                return true;
            } catch (err) {
                last = safeErr(err);
                log('gagal push node_config', nodeId, `percobaan ${i + 1}:`, last);
                if (i < attempts - 1) await sleep(configRetryMs);
            }
        }
        return false;
    }

    async function ensureConfigPushed() {
        if (!state.activeId || !state.leaseId) return false;
        const tunnelUrl = readTunnelUrl();
        if (!tunnelUrl) return false;
        let keyPrefix = '';
        try { keyPrefix = getSnapshotKey().toString('hex').slice(0, 8); } catch { return false; }
        const key = `${state.activeId}|${state.leaseId}|${state.epoch}|${tunnelUrl}|${keyPrefix}`;
        if (state.pushedConfigKey === key) return true;
        try {
            await pushNodeConfig(state.activeId);
            log('config node', state.activeId, 'disinkronkan');
            return true;
        } catch (err) {
            log('push node_config', state.activeId, 'gagal:', safeErr(err));
            return false;
        }
    }

    function issueLease(nodeId, { shiftStartedAt = now(), shiftEndsAt = shiftStartedAt + shiftMs } = {}) {
        state.epoch = Math.max(1, Number(state.epoch || 0) + 1);
        state.leaseId = crypto.randomBytes(16).toString('hex');
        state.activeId = nodeId;
        state.leaseIssuedAt = now();
        state.shiftStartedAt = shiftStartedAt;
        state.shiftEndsAt = shiftEndsAt;
        state.shiftTargetEndsAt = shiftEndsAt;
        state.pushedConfigKey = '';
        state.opencodeLeaseKey = '';
        state.opencodeLeaseAttemptAt = 0;
        state.activeWaDownSince = 0;
        state.activeIssue = null;
        const ns = state.nodes[nodeId];
        if (ns) {
            ns.status = STATUS.AKTIF;
            ns.health = 'online';
            ns.cooldownUntil = 0;
            ns.lastError = '';
        }
        saveState();
        return { activeId: nodeId, leaseId: state.leaseId, epoch: state.epoch, issuedAt: state.leaseIssuedAt, shiftStartedAt, shiftEndsAt };
    }

    function revokeLease() {
        state.epoch = Math.max(1, Number(state.epoch || 0) + 1);
        state.leaseId = '';
        state.activeId = null;
        state.leaseIssuedAt = 0;
        state.shiftStartedAt = 0;
        state.shiftEndsAt = 0;
        state.shiftTargetEndsAt = 0;
        state.pushedConfigKey = '';
        state.opencodeLeaseKey = '';
        state.opencodeLeaseAttemptAt = 0;
        state.activeWaDownSince = 0;
        state.needsRecovery = true;
        for (const n of nodes) {
            const ns = state.nodes[n.id];
            if (ns && ns.status === STATUS.AKTIF) {
                ns.status = ns.cooldownUntil > now() ? STATUS.COOLDOWN : STATUS.STANDBY;
                ns.health = ns.status === STATUS.COOLDOWN ? 'cooldown' : 'standby';
                ns.svcActive = false;
            }
        }
        saveState();
        return { epoch: state.epoch };
    }

    function updateDashboardUsers(pack, nodeId) {
        if (!Array.isArray(pack?.users)) return;
        try {
            const users = pack.users.slice(0, 2000).map((u) => ({
                number: String(u?.number || ''),
                displayNumber: String(u?.displayNumber || ''),
                name: String(u?.name || ''),
                pushName: String(u?.pushName || ''),
            }));
            atomicWriteJson(dashboardUsersFile, {
                version: 1,
                updatedAt: now(),
                nodeId,
                botNumbers: Array.isArray(pack.botNumbers) ? pack.botNumbers.map((x) => String(x || '')) : [],
                users,
            }, 0o600);
        } catch (err) {
            log('cache pengguna dashboard gagal:', safeErr(err));
        }
    }

    async function packRemoteNode(nodeId, { force = false } = {}) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        // Pastikan state_snapshot di node memakai profil yang sama sebelum pack.
        await syncNodeAppConfig(nodeId);
        const cmd = `cd ${shq(remoteDir)} && TMPDIR=${shq(remoteTmpDir)} node ${shq(`${remoteDir}/state_snapshot.mjs`)} pack --dir ${shq(remoteDir)}${force ? ' --force' : ''}`;
        const res = await ssh.run(node.sshHost, cmd, { timeoutMs: 120000 });
        const pack = parseLastJson(res.stdout);
        if (res.code !== 0 || !pack || pack.ok !== true) {
            const cls = classifySshRes(res);
            const err = new Error(`pack ${nodeId} gagal: ${safeErr(pack?.error || res.stderr || `exit ${res.code}`)}`);
            err.kind = cls?.kind || 'snapshot';
            err.wakeAt = cls?.wakeAt || 0;
            throw err;
        }
        updateDashboardUsers(pack, nodeId);
        return pack;
    }

    async function captureSnapshot(nodeId, { force = false, reason = 'periodic', store = true } = {}) {
        const node = nodeById.get(nodeId);
        const pack = await packRemoteNode(nodeId, { force });
        if (!pack.changed) {
            return { changed: false, pack, sha256: pack.sha256 || '', bytes: Number(pack.bytes) || 0, buffer: null };
        }
        if (!pack.file || !pack.sha256) throw new Error(`pack ${nodeId} tidak mengembalikan file/sha256`);
        let buffer;
        if (snapshotViaTunnel) {
            // Transfer terenkripsi lewat tunnel HTTPS (proxy SSH memutus transfer besar).
            const cmd = `cd ${shq(remoteDir)} && TMPDIR=${shq(remoteTmpDir)} node ${shq(`${remoteDir}/snapshot_transfer.mjs`)} upload ${shq(pack.file)} --config ${shq(`${remoteDir}/node_config.json`)}`;
            const up = await ssh.run(node.sshHost, cmd, { timeoutMs: 45000 });
            const upOut = parseLastJson(up.stdout);
            if (up.code !== 0 || !upOut || upOut.ok !== true || !/^[a-f0-9]{24}$/.test(String(upOut.id || ''))) {
                const cls = classifySshRes(up);
                const err = new Error('upload snapshot via tunnel gagal: ' + safeErr(upOut?.error || up.stderr || `exit ${up.code}`));
                err.kind = cls?.kind || 'snapshot';
                err.wakeAt = cls?.wakeAt || 0;
                throw err;
            }
            const inFile = path.join(snapshotInboxDir, `${upOut.id}.bin`);
            let blob;
            try { blob = fs.readFileSync(inFile); } catch { throw new Error('file inbox snapshot tidak ditemukan'); }
            try { fs.unlinkSync(inFile); } catch {}
            buffer = decryptSnapshotBlob(blob);
        } else {
            fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
            const localFile = path.join(tmpDir, `dl-${nodeId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`);
            try {
                const dl = await ssh.download(node.sshHost, pack.file, localFile, { timeoutMs: 120000, expectedBytes: Number(pack.bytes), expectedSha: pack.sha256 });
                if (dl && typeof dl === 'object' && dl.code !== undefined && dl.code !== 0) {
                    throw new Error('scp download snapshot gagal: ' + safeErr(dl.stderr || `exit ${dl.code}`));
                }
                buffer = fs.readFileSync(localFile);
            } finally {
                try { fs.unlinkSync(localFile); } catch {}
            }
        }
        const digest = sha256Hex(buffer);
        if (digest !== pack.sha256) throw new Error('sha256 snapshot tidak cocok setelah download');
        if (Number(pack.bytes) >= 0 && buffer.length !== Number(pack.bytes)) throw new Error('ukuran snapshot tidak cocok');
        let entry = null;
        if (store) {
            entry = vault.putRevision({
                buffer,
                meta: { nodeId, reason, db: pack.db || null, host: pack.host || '', packedAt: pack.packedAt || 0 },
            });
        }
        state.lastSnapshot = {
            at: now(),
            sha256: digest,
            bytes: buffer.length,
            nodeId,
            reason,
            revisionId: entry?.id || '',
            db: pack.db || null,
        };
        const ns = state.nodes[nodeId];
        if (ns) {
            ns.syncRevision = digest.slice(0, 12);
            ns.lastPushedAt = now();
        }
        saveState();
        return { changed: true, pack, sha256: digest, bytes: buffer.length, revisionId: entry?.id || '', buffer };
    }

    async function pushSnapshotToNode(nodeId, buffer, expectedSha) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        if (!Buffer.isBuffer(buffer)) throw new Error('buffer snapshot tidak valid');
        if (sha256Hex(buffer) !== expectedSha) throw new Error('buffer snapshot tidak cocok dengan sha256');
        // Profil harus sudah benar di node tujuan sebelum extract memvalidasi arsip.
        await syncNodeAppConfig(nodeId);
        const base = `push-${nodeId}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`;
        const staging = `${remoteDir}/staging`;
        const remoteTar = `${staging}/${base}`;
        if (snapshotViaTunnel) {
            const id = crypto.randomBytes(12).toString('hex');
            const blob = encryptSnapshotBlob(buffer);
            fs.mkdirSync(snapshotOutboxDir, { recursive: true, mode: 0o700 });
            const outboxFile = path.join(snapshotOutboxDir, `${id}.bin`);
            const tmpOut = `${outboxFile}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
            fs.writeFileSync(tmpOut, blob, { mode: 0o600 });
            try { fs.chmodSync(tmpOut, 0o600); } catch {}
            fs.renameSync(tmpOut, outboxFile);
            try {
                await pushTransferConfig(nodeId);
                const dlCmd = `umask 077 && cd ${shq(remoteDir)} && TMPDIR=${shq(remoteTmpDir)} node ${shq(`${remoteDir}/snapshot_transfer.mjs`)} download ${shq(remoteTar)} --id ${shq(id)} --sha256 ${shq(expectedSha)} --config ${shq(`${remoteDir}/node_config.json`)}`;
                const dlRes = await ssh.run(node.sshHost, dlCmd, { timeoutMs: 120000 });
                const dlOut = parseLastJson(dlRes.stdout);
                if (dlRes.code !== 0 || !dlOut || dlOut.ok !== true) {
                    throw new Error('download snapshot via tunnel gagal: ' + safeErr(dlOut?.error || dlRes.stderr || `exit ${dlRes.code}`));
                }
                if (String(dlOut.sha256 || '').toLowerCase() !== String(expectedSha).toLowerCase()) {
                    throw new Error('sha256 snapshot di node tidak cocok');
                }
                const ex = await ssh.run(node.sshHost, `cd ${shq(remoteDir)} && TMPDIR=${shq(remoteTmpDir)} node ${shq(`${remoteDir}/state_snapshot.mjs`)} extract ${shq(remoteTar)} --dir ${shq(remoteDir)}`, { timeoutMs: 120000 });
                const out = parseLastJson(ex.stdout);
                if (ex.code !== 0 || !out || out.ok !== true) {
                    throw new Error('extract snapshot gagal: ' + safeErr(out?.error || ex.stderr || `exit ${ex.code}`));
                }
                if (out.sha256 && String(out.sha256).toLowerCase() !== String(expectedSha).toLowerCase()) {
                    throw new Error('sha256 hasil extract tidak cocok');
                }
                return out;
            } finally {
                try { await ssh.run(node.sshHost, `rm -f ${shq(remoteTar)}`, { timeoutMs: 8000 }); } catch {}
                try { fs.unlinkSync(outboxFile); } catch {}
            }
        }
        fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
        const localFile = path.join(tmpDir, base);
        fs.writeFileSync(localFile, buffer, { mode: 0o600 });
        try {
            const mk = await ssh.run(node.sshHost, `umask 077 && mkdir -p ${shq(staging)} && chmod 700 ${shq(staging)}`, { timeoutMs: 10000 });
            if (mk.code !== 0) throw new Error('gagal siapkan staging: ' + safeErr(mk.stderr || `exit ${mk.code}`));
            const up = await ssh.upload(node.sshHost, localFile, remoteTar, { timeoutMs: 120000 });
            if (up && typeof up === 'object' && up.code !== undefined && up.code !== 0) {
                throw new Error('scp upload snapshot gagal: ' + safeErr(up.stderr || `exit ${up.code}`));
            }
            const vf = await ssh.run(node.sshHost, `sha256sum ${shq(remoteTar)}`, { timeoutMs: 15000 });
            const remoteSha = String(vf.stdout || '').trim().split(/\s+/)[0] || '';
            if (vf.code !== 0 || remoteSha !== expectedSha) throw new Error('sha256 remote tidak cocok setelah upload');
            const ex = await ssh.run(node.sshHost, `cd ${shq(remoteDir)} && TMPDIR=${shq(remoteTmpDir)} node ${shq(`${remoteDir}/state_snapshot.mjs`)} extract ${shq(remoteTar)} --dir ${shq(remoteDir)}`, { timeoutMs: 120000 });
            const out = parseLastJson(ex.stdout);
            if (ex.code !== 0 || !out || out.ok !== true) {
                throw new Error('extract snapshot gagal: ' + safeErr(out?.error || ex.stderr || `exit ${ex.code}`));
            }
            if (out.sha256 && out.sha256 !== expectedSha) throw new Error('sha256 hasil extract tidak cocok');
            return out;
        } finally {
            try { await ssh.run(node.sshHost, `rm -f ${shq(remoteTar)}`, { timeoutMs: 8000 }); } catch {}
            try { fs.unlinkSync(localFile); } catch {}
        }
    }

    async function safeStopNodeMachine(nodeId) {
        const ns = state.nodes[nodeId];
        if (!ns || state.activeId === nodeId) return false;
        try {
            await api.stopMachine(nodeId, { timeoutMs: stopTimeoutMs, pollMs: stopPollMs });
            if (!(ns.cooldownUntil > now())) {
                ns.machineState = 'stopped';
                ns.status = STATUS.STANDBY;
                ns.health = 'standby';
                ns.svcActive = false;
                ns.lastError = '';
                ns.cooldownUntil = 0;
            }
            saveState();
            return true;
        } catch (err) {
            if (err?.kind === 'cooldown') markNodeCooldown(nodeId, cooldownWake(err));
            else ns.lastError = safeErr(err);
            saveState();
            return false;
        }
    }

    async function ensureMachineRunning(nodeId) {
        const node = nodeById.get(nodeId);
        const ns = state.nodes[nodeId];
        if (!node || !ns) return { ok: false, kind: 'config', error: 'node tidak dikenal' };
        if (ns.status === STATUS.COOLDOWN && ns.cooldownUntil > now()) {
            return { ok: false, kind: 'cooldown', wakeAt: ns.cooldownUntil };
        }
        let sum = null;
        try {
            const raw = await api.getMachine(nodeId);
            sum = summarizeMachine(raw);
            if (sum) applyMachineSummary(nodeId, sum);
        } catch (err) {
            if (err?.kind === 'cooldown') {
                const wake = cooldownWake(err);
                markNodeCooldown(nodeId, wake);
                saveState();
                return { ok: false, kind: 'cooldown', wakeAt: wake };
            }
            ns.lastError = safeErr(err);
            saveState();
            return { ok: false, kind: 'error', error: ns.lastError };
        }
        if (sum && sum.state === 'paused' && (Number(sum.cooldownUntil) || 0) > now()) {
            markNodeCooldown(nodeId, sum.cooldownUntil);
            saveState();
            return { ok: false, kind: 'cooldown', wakeAt: sum.cooldownUntil };
        }
        if (!(sum && sum.state === 'running' && sum.ready)) {
            try {
                const m = await api.startMachine(nodeId, { timeoutMs: startTimeoutMs, pollMs: startPollMs });
                sum = summarizeMachine(m);
                if (sum) applyMachineSummary(nodeId, sum);
            } catch (err) {
                if (err?.kind === 'cooldown' || err?.status === 409) {
                    let wake = cooldownWake(err);
                    try {
                        const cur = summarizeMachine(await api.getMachine(nodeId));
                        if (cur) {
                            applyMachineSummary(nodeId, cur);
                            if ((Number(cur.cooldownUntil) || 0) > wake && cur.state === 'paused') wake = cur.cooldownUntil;
                        }
                    } catch {}
                    markNodeCooldown(nodeId, wake);
                    saveState();
                    return { ok: false, kind: 'cooldown', wakeAt: wake };
                }
                ns.lastError = safeErr(err);
                saveState();
                return { ok: false, kind: 'error', error: ns.lastError };
            }
            if (sum && sum.state === 'paused' && (Number(sum.cooldownUntil) || 0) > now()) {
                markNodeCooldown(nodeId, sum.cooldownUntil);
                saveState();
                return { ok: false, kind: 'cooldown', wakeAt: sum.cooldownUntil };
            }
            if (!(sum && sum.state === 'running' && sum.ready)) {
                try {
                    const cur = summarizeMachine(await api.getMachine(nodeId));
                    if (cur) { sum = cur; applyMachineSummary(nodeId, cur); }
                } catch {}
            }
            if (!(sum && sum.state === 'running' && sum.ready)) {
                ns.lastError = 'mesin belum running/ready';
                saveState();
                return { ok: false, kind: 'error', error: ns.lastError };
            }
        }
        const maxAttempts = Math.max(1, Math.ceil(nodeReadyTimeoutMs / readyPollMs));
        let lastErr = '';
        let runtimeSynced = false;
        for (let i = 0; i < maxAttempts; i++) {
            // Sinkronkan kode runtime dulu: node lama bisa belum punya pg_db.js/pg_tunnel.js
            // sehingga `state_snapshot.mjs info` gagal sebelum runtime diperbarui.
            if (!runtimeSynced) {
                try {
                    const synced = await syncNodeRuntimeFiles(nodeId);
                    runtimeSynced = true;
                    if (Array.isArray(synced) && synced.length) {
                        log('runtime node disinkronkan sebelum verifikasi:', nodeId, `(${synced.length} file)`);
                    }
                } catch (err) {
                    lastErr = 'sinkron runtime: ' + safeErr(err);
                    if (i < maxAttempts - 1) { await sleep(readyPollMs); continue; }
                    break;
                }
            }
            const vr = await verifyNodeReady(nodeId);
            if (vr.ok) {
                try {
                    await syncNodeRuntimeFiles(nodeId);
                    await syncNodeSshBundle(nodeId);
                    await installOpencodeUnitOnNode(nodeId);
                    if (nodeId !== state.activeId) await stopOpencodeOnNode(nodeId).catch(() => false);
                } catch (err) {
                    ns.lastError = ('sinkron runtime/ssh: ' + safeErr(err)).slice(0, 160);
                    saveState();
                    return { ok: false, kind: 'error', error: ns.lastError };
                }
                ns.machineState = 'running';
                ns.lastCheckedAt = now();
                ns.lastOnlineAt = now();
                ns.workerReady = true;
                ns.lastError = '';
                if (nodeId !== state.activeId && !(ns.cooldownUntil > now())) {
                    ns.status = STATUS.STANDBY;
                    ns.health = 'standby';
                }
                saveState();
                return { ok: true, info: vr.info };
            }
            if (vr.kind === 'cooldown') {
                const wake = vr.wakeAt || now() + 5 * 60 * 1000;
                markNodeCooldown(nodeId, wake);
                saveState();
                return { ok: false, kind: 'cooldown', wakeAt: wake };
            }
            lastErr = vr.error || 'node belum siap';
            if (i < maxAttempts - 1) await sleep(readyPollMs);
        }
        ns.lastError = ('node tidak siap: ' + lastErr).slice(0, 160);
        saveState();
        return { ok: false, kind: 'error', error: ns.lastError };
    }

    async function stopBotOnNode(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) return false;
        try {
            const res = await ssh.run(node.sshHost, `sudo -n systemctl stop ${shq(primaryService)} >/dev/null 2>&1 || true; sudo -n systemctl is-active ${shq(primaryService)} 2>/dev/null || true`, { timeoutMs: 15000 });
            if (res.code !== 0) return false;
            const last = String(res.stdout || '').trim().split(/\r?\n/).pop() || '';
            return last !== 'active' && last !== 'activating' && last !== 'deactivating';
        } catch {
            return false;
        }
    }

    async function startBotOnNode(nodeId) {
        const node = nodeById.get(nodeId);
        if (!node) throw new Error('node tidak dikenal');
        const res = await ssh.run(node.sshHost, `sudo -n systemctl reset-failed ${shq(primaryService)} >/dev/null 2>&1 || true; sudo -n systemctl start ${shq(primaryService)}`, { timeoutMs: 25000 });
        if (res.code !== 0) throw new Error(`start ${primaryService} gagal: ` + safeErr(res.stderr || `exit ${res.code}`));
    }

    function heartbeatConnected(hb) {
        return !!(hb && (hb.appConnected === true || hb.waConnected === true));
    }

    const notConnectedReason = app.profile === 'whatsapp-bot' ? 'WA tidak tersambung' : 'aplikasi belum siap (appConnected=false)';

    async function waitBotReady(nodeId, { timeoutMs = botStartTimeoutMs, minSeenAt = now() } = {}) {
        const attempts = Math.max(1, Math.ceil(timeoutMs / botPollMs));
        for (let i = 0; i < attempts; i++) {
            const hb = readHeartbeat(nodeId);
            if (hb
                && hb.nodeId === nodeId
                && hb.leaseValid === true
                && hb.leaseId === state.leaseId
                && Number(hb.epoch) === Number(state.epoch)
                && Number(hb.lastSeenAt) >= minSeenAt - 1000
                && (!app.requireConnected || heartbeatConnected(hb))) {
                return hb;
            }
            if (i < attempts - 1) await sleep(botPollMs);
        }
        return null;
    }

    function candidateOrder(fromId, preferredTargetId = null) {
        if (preferredTargetId && nodes.some(n => n.id === preferredTargetId)) {
            const rest = nodes.map(n => n.id).filter(id => id !== preferredTargetId);
            return [preferredTargetId, ...rest];
        }
        const idx = nodes.findIndex((n) => n.id === fromId);
        const out = [];
        if (idx < 0) {
            for (const n of nodes) out.push(n.id);
            return out;
        }
        for (let i = 1; i < nodes.length; i++) out.push(nodes[(idx + i) % nodes.length].id);
        for (let i = 0; i < nodes.length; i++) {
            const id = nodes[(idx + i) % nodes.length].id;
            if (!out.includes(id)) out.push(id);
        }
        return out;
    }

    async function reconcileStandbyNodes() {
        if (state.needsRecovery || !state.activeId || state.draining) return;
        for (const node of nodes) {
            if (node.id === state.activeId) continue;
            const ns = state.nodes[node.id];
            if (!ns) continue;
            if (ns.status === STATUS.COOLDOWN && ns.cooldownUntil > now()) continue;
            const shouldStop = ns.machineState === 'running'
                || (ns.machineState === 'paused' && !(ns.cooldownUntil > now()));
            if (!shouldStop) continue;
            if (now() - (ns.lastStopAttemptAt || 0) < 15000) continue;
            ns.lastStopAttemptAt = now();
            const ok = await safeStopNodeMachine(node.id);
            if (ok) log('standby', node.id, 'dihentikan (cold standby)');
            else if (!(ns.cooldownUntil > now())) log('gagal menghentikan standby', node.id, ':', ns.lastError || 'error');
        }
    }

    async function attemptRecovery(preferredTargetId = null) {
        if (state.retryAfter && now() < state.retryAfter) return false;
        if (!state.recovery) state.recovery = { reason: 'bootstrap', fromId: null, at: now(), attempts: 0 };
        const rec = { ...state.recovery };
        const fromId = rec.fromId || null;
        const order = candidateOrder(fromId, preferredTargetId || state.rotation?.targetId);
        let lastErr = '';
        for (const nodeId of order) {
            const ns = state.nodes[nodeId];
            if (ns.status === STATUS.COOLDOWN && ns.cooldownUntil > now()) {
                lastErr = `${nodeId} cooldown sampai ${new Date(ns.cooldownUntil).toISOString()}`;
                continue;
            }
            log('recovery: mencoba', nodeId);
            const sr = await ensureMachineRunning(nodeId);
            if (!sr.ok) {
                lastErr = sr.error || (sr.kind === 'cooldown' ? `cooldown sampai ${new Date(sr.wakeAt || 0).toISOString()}` : 'start gagal');
                if (sr.kind === 'cooldown') log('recovery:', nodeId, lastErr);
                else { log('recovery:', nodeId, 'gagal start:', lastErr); await safeStopNodeMachine(nodeId); }
                continue;
            }
            let latest = null;
            try { latest = vault.getLatestValid(); } catch (err) { lastErr = 'vault: ' + safeErr(err); }
            if (!latest || !Buffer.isBuffer(latest.buffer)) {
                lastErr = 'vault belum punya snapshot valid';
                log('recovery: menunggu snapshot vault yang valid');
                break;
            }
            let restored = false;
            try {
                const out = await pushSnapshotToNode(nodeId, latest.buffer, latest.entry.sha256);
                const vr = await verifyNodeReady(nodeId, { requireState: true });
                if (!vr.ok) throw new Error(vr.error || 'verifikasi state gagal');
                restored = true;
                log('recovery:', nodeId, 'state dipulihkan dari vault', String(latest.entry.sha256).slice(0, 12), 'db', JSON.stringify(out.db || null));
            } catch (err) {
                lastErr = 'restore: ' + safeErr(err);
                log('recovery: restore ke', nodeId, 'gagal:', safeErr(err));
            }
            if (!restored) {
                await safeStopNodeMachine(nodeId);
                continue;
            }
            const leaseStart = now();
            issueLease(nodeId, { shiftStartedAt: leaseStart, shiftEndsAt: leaseStart + shiftMs });
            const cfgOk = await pushNodeConfigRetry(nodeId);
            let ready = false;
            let startErr = '';
            if (!cfgOk) startErr = 'push node_config gagal';
            else {
                try {
                    await installOpencodeUnitOnNode(nodeId);
                    await startOpencodeOnNode(nodeId);
                    await startBotOnNode(nodeId);
                    const startAt = now();
                    const hb = await waitBotReady(nodeId, { minSeenAt: startAt });
                    ready = !!hb;
                    if (!ready) startErr = 'heartbeat/WA belum siap sebelum timeout';
                } catch (err) {
                    startErr = safeErr(err);
                }
            }
            if (ready) {
                state.needsRecovery = false;
                state.recovery = null;
                state.retryAfter = 0;
                const ns2 = state.nodes[nodeId];
                ns2.status = STATUS.AKTIF;
                ns2.health = 'online';
                ns2.svcActive = true;
                ns2.lastOnlineAt = now();
                ns2.lastError = '';
                state.lastHandover = {
                    from: fromId,
                    to: nodeId,
                    at: now(),
                    mode: rec.reason === 'bootstrap' ? 'bootstrap' : 'failover',
                };
                state.activeIssue = null;
                state.activeWaDownSince = 0;
                state.draining = null;
                state.lastProbeAt = 0;
                state.lastSnapshotAttemptAt = 0;
                saveState();
                log('recovery sukses: aktif', nodeId, '| mode', state.lastHandover.mode, '| epoch', state.epoch);
                return true;
            }
            log('recovery: bot di', nodeId, 'gagal siap:', startErr || 'timeout');
            lastErr = startErr || 'bot belum siap';
            revokeLease();
            await stopBotOnNode(nodeId);
            await safeStopNodeMachine(nodeId);
            state.needsRecovery = true;
            if (!state.recovery) state.recovery = rec;
            saveState();
        }
        state.needsRecovery = true;
        state.recovery = {
            ...(state.recovery || rec),
            lastError: safeErr(lastErr),
            attempts: Number(state.recovery?.attempts || rec.attempts || 0) + 1,
        };
        state.retryAfter = now() + recoveryRetryMs;
        saveState();
        log('recovery belum berhasil; coba lagi nanti:', safeErr(lastErr) || 'tidak ada kandidat');
        return false;
    }

    async function rollbackToNode(nodeId) {
        const t = now();
        log('rollback: mencoba menghidupkan kembali', nodeId);
        issueLease(nodeId, { shiftStartedAt: t, shiftEndsAt: t + rollbackShiftMs });
        state.draining = null;
        state.rotation = null;
        saveState();
        const cfgOk = await pushNodeConfigRetry(nodeId);
        if (!cfgOk) return false;
        try {
            await installOpencodeUnitOnNode(nodeId);
            await startOpencodeOnNode(nodeId);
            await startBotOnNode(nodeId);
        } catch (err) {
            log('rollback: start OpenCode/bot gagal:', safeErr(err));
            return false;
        }
        const hb = await waitBotReady(nodeId, { minSeenAt: now() });
        if (!hb) {
            log('rollback: heartbeat/WA belum siap');
            return false;
        }
        const ns = state.nodes[nodeId];
        ns.status = STATUS.AKTIF;
        ns.health = 'online';
        ns.svcActive = true;
        ns.lastOnlineAt = now();
        ns.lastError = '';
        state.needsRecovery = false;
        state.recovery = null;
        state.activeWaDownSince = 0;
        state.activeIssue = null;
        saveState();
        log('rollback sukses: kembali aktif di', nodeId);
        return true;
    }

    async function performFailover(reason) {
        const oldId = state.activeId;
        log('FAILOVER dimulai:', reason || 'heartbeat', oldId ? `dari ${oldId}` : '');
        if (oldId) {
            try {
                const cap = await captureSnapshot(oldId, { force: true, reason: 'failover', store: true });
                if (cap.changed) log('failover: snapshot terbaru node lama tersimpan', String(cap.sha256).slice(0, 12));
            } catch (err) {
                log('failover: snapshot node lama gagal, pakai vault terakhir:', safeErr(err));
            }
        }
        const oldNs = oldId ? state.nodes[oldId] : null;
        const oldWasCooldown = !!(oldNs && (oldNs.cooldownUntil > now() || state.activeIssue?.kind === 'cooldown'));
        revokeLease();
        let stopped = true;
        if (oldId) stopped = await stopBotOnNode(oldId);
        if (oldId && !stopped && fenceGraceMs > 0) await sleep(fenceGraceMs);
        if (oldId) {
            try { await checkpointOpencodeOnNode(oldId); } catch {}
            await stopOpencodeOnNode(oldId).catch(() => false);
            try { await checkpointOpencodeOnNode(oldId); } catch {}
        }
        if (oldId && oldNs) {
            oldNs.svcActive = false;
            oldNs.lastError = ('failover: ' + safeErr(reason || 'heartbeat')).slice(0, 160);
            if (oldWasCooldown || oldNs.cooldownUntil > now()) {
                if (!(oldNs.cooldownUntil > now())) oldNs.cooldownUntil = now() + 5 * 60 * 1000;
                oldNs.status = STATUS.COOLDOWN;
                oldNs.health = 'cooldown';
            } else {
                oldNs.status = STATUS.STANDBY;
                oldNs.health = 'standby';
            }
        }
        state.needsRecovery = true;
        state.recovery = { reason: 'failover', fromId: oldId || null, at: now(), attempts: 0, lastError: safeErr(reason || 'heartbeat') };
        state.retryAfter = 0;
        state.lastSnapshotAttemptAt = 0;
        saveState();
        log('failover: lease dicabut (epoch', state.epoch, '); mencoba pulih di node berikutnya');
        return await attemptRecovery();
    }

    async function performRotation(preferredTargetId = null) {
        const oldId = state.activeId;
        if (!oldId || !state.leaseId) return false;
        const targetId = preferredTargetId || state.rotation?.targetId || null;
        const candidates = candidateOrder(oldId, targetId);
        let lastError = '';
        for (const cand of candidates) {
            if (state.activeId !== oldId || !state.leaseId) return false;
            const cns = state.nodes[cand];
            if (cns.status === STATUS.COOLDOWN && cns.cooldownUntil > now()) {
                lastError = `${cand} cooldown`;
                continue;
            }
            log('rotasi: menyiapkan kandidat', cand);
            const startRes = await ensureMachineRunning(cand);
            if (!startRes.ok) {
                lastError = startRes.error || 'start gagal';
                if (startRes.kind === 'cooldown') log('rotasi:', cand, 'cooldown sampai', new Date(startRes.wakeAt || 0).toISOString());
                else { log('rotasi:', cand, 'gagal start:', lastError); await safeStopNodeMachine(cand); }
                continue;
            }
            // Aturan owner: sebelum node aktif mati/rotasi, file runtime node aktif wajib
            // disinkronkan & disamakan dengan node berikutnya. Gagal = rotasi dibatalkan.
            try {
                await syncNodeRuntimeFiles(cand, { sourceNodeId: oldId });
                const mirror = await verifyRuntimeMirror(oldId, cand);
                if (!mirror.ok) {
                    throw new Error(`file runtime belum identik (hilang di aktif: ${mirror.missingSource.join(', ') || '-'}; beda: ${mirror.mismatched.join(', ') || '-'})`);
                }
                log('rotasi: runtime', oldId, '→', cand, 'identik & tersinkron sebelum cutover');
            } catch (err) {
                lastError = 'sync runtime sebelum cutover: ' + safeErr(err);
                log('rotasi: sync runtime', oldId, '→', cand, 'gagal:', safeErr(err));
                await safeStopNodeMachine(cand);
                continue;
            }
            let baseCap = null;
            try {
                baseCap = await captureSnapshot(oldId, { force: true, reason: 'rotation-baseline', store: true });
            } catch (err) {
                lastError = 'snapshot baseline: ' + safeErr(err);
                log('rotasi: snapshot baseline gagal:', safeErr(err));
                await safeStopNodeMachine(cand);
                break;
            }
            let baseOk = false;
            try {
                const out = await pushSnapshotToNode(cand, baseCap.buffer, baseCap.sha256);
                const vr = await verifyNodeReady(cand, { requireState: true });
                if (!vr.ok) throw new Error(vr.error || 'verifikasi state gagal');
                baseOk = true;
                log('rotasi: baseline tersinkron ke', cand, 'db', JSON.stringify(out.db || null));
            } catch (err) {
                lastError = 'baseline: ' + safeErr(err);
                log('rotasi: baseline ke', cand, 'gagal:', safeErr(err));
            }
            if (!baseOk) {
                await safeStopNodeMachine(cand);
                continue;
            }
            if (state.activeId !== oldId || !state.leaseId) return false;
            // --- cutover ---
            state.draining = { id: oldId, to: cand, at: now() };
            saveState();
            revokeLease();
            // Pastikan bot lama benar-benar berhenti (self-fence via lease bila SSH gagal).
            let oldStopped = await stopBotOnNode(oldId).catch(() => false);
            if (!oldStopped && fenceGraceMs > 0) {
                await sleep(fenceGraceMs);
            }
            // Checkpoint DB OpenCode, hentikan server lama agar DB/WAL bersih sebelum snapshot final.
            try { await checkpointOpencodeOnNode(oldId); } catch (err) { log('rotasi: checkpoint awal DB OpenCode:', safeErr(err)); }
            await stopOpencodeOnNode(oldId).catch(() => false);
            try { await checkpointOpencodeOnNode(oldId); } catch (err) { log('rotasi: checkpoint akhir DB OpenCode:', safeErr(err)); }
            let finalCap = null;
            try {
                finalCap = await captureSnapshot(oldId, { force: true, reason: 'rotation', store: true });
                log('rotasi: snapshot final dari', oldId, 'tersimpan', String(finalCap.sha256).slice(0, 12), finalCap.bytes, 'byte');
            } catch (err) {
                lastError = 'snapshot final: ' + safeErr(err);
                log('rotasi: snapshot final gagal:', safeErr(err));
            }
            if (!finalCap) {
                const rb = await rollbackToNode(oldId);
                if (rb) {
                    state.draining = null;
                    state.rotation = null;
                    saveState();
                    await safeStopNodeMachine(cand);
                    log('rotasi dibatalkan; tetap di', oldId);
                    return false;
                }
                revokeLease();
                state.draining = null;
                state.needsRecovery = true;
                state.recovery = { reason: 'rotation-rollback-failed', fromId: oldId, at: now(), lastError: safeErr(lastError) };
                state.retryAfter = 0;
                saveState();
                await safeStopNodeMachine(cand);
                return false;
            }
            let pushOk = false;
            try {
                const out = await pushSnapshotToNode(cand, finalCap.buffer, finalCap.sha256);
                const vr = await verifyNodeReady(cand, { requireState: true });
                if (!vr.ok) throw new Error(vr.error || 'verifikasi state gagal');
                pushOk = true;
                log('rotasi: state final dipulihkan ke', cand, 'sha', finalCap.sha256.slice(0, 12), 'db', JSON.stringify(out.db || null));
            } catch (err) {
                lastError = 'restore final: ' + safeErr(err);
                log('rotasi: restore final ke', cand, 'gagal:', safeErr(err));
            }
            if (!pushOk) {
                const rb = await rollbackToNode(oldId);
                if (rb) {
                    state.draining = null;
                    state.rotation = null;
                    saveState();
                    await safeStopNodeMachine(cand);
                    log('rotasi dibatalkan; tetap di', oldId);
                    return false;
                }
                revokeLease();
                state.draining = null;
                state.needsRecovery = true;
                state.recovery = { reason: 'rotation-restore-failed', fromId: oldId, at: now(), lastError: safeErr(lastError) };
                state.retryAfter = 0;
                saveState();
                await safeStopNodeMachine(cand);
                return false;
            }
            const tStart = now();
            issueLease(cand, { shiftStartedAt: tStart, shiftEndsAt: tStart + shiftMs });
            state.draining = { id: oldId, to: cand, at: now() };
            saveState();
            const cfgOk = await pushNodeConfigRetry(cand);
            let ready = false;
            let startErr = '';
            if (!cfgOk) startErr = 'push node_config gagal';
            else {
                try {
                    await installOpencodeUnitOnNode(cand);
                    await startOpencodeOnNode(cand);
                    await startBotOnNode(cand);
                    const startAt = now();
                    const hb = await waitBotReady(cand, { minSeenAt: startAt });
                    ready = !!hb;
                    if (!ready) startErr = 'heartbeat/WA belum siap sebelum timeout';
                } catch (err) {
                    startErr = safeErr(err);
                }
            }
            if (ready) {
                state.needsRecovery = false;
                state.recovery = null;
                state.rotation = null;
                state.rotationRetryAt = 0;
                state.draining = null;
                const ns = state.nodes[cand];
                ns.status = STATUS.AKTIF;
                ns.health = 'online';
                ns.svcActive = true;
                ns.lastOnlineAt = now();
                ns.lastError = '';
                const ons = state.nodes[oldId];
                if (ons.cooldownUntil > now()) {
                    ons.status = STATUS.COOLDOWN;
                    ons.health = 'cooldown';
                } else {
                    ons.status = STATUS.STANDBY;
                    ons.health = 'standby';
                    ons.cooldownUntil = 0;
                }
                ons.svcActive = false;
                state.lastHandover = { from: oldId, to: cand, at: now(), mode: 'smooth' };
                state.activeWaDownSince = 0;
                state.activeIssue = null;
                state.lastProbeAt = 0;
                state.lastSnapshotAttemptAt = 0;
                saveState();
                log('rotasi sukses:', oldId, '->', cand, '| shift berakhir', new Date(state.shiftEndsAt).toISOString());
                await reconcileStandbyNodes();
                saveState();
                return true;
            }
            log('rotasi: bot di', cand, 'gagal siap:', startErr || 'timeout');
            lastError = startErr || 'bot baru belum siap';
            revokeLease();
            await stopBotOnNode(cand).catch(() => false);
            const rb = await rollbackToNode(oldId);
            if (rb) {
                state.draining = null;
                state.rotation = null;
                saveState();
                await safeStopNodeMachine(cand);
                log('rotasi dibatalkan; kembali ke', oldId);
                return false;
            }
            revokeLease();
            state.draining = null;
            state.needsRecovery = true;
            state.recovery = { reason: 'rotation-failed', fromId: oldId, at: now(), lastError: safeErr(lastError) };
            state.retryAfter = 0;
            saveState();
            await safeStopNodeMachine(cand);
            return false;
        }
        log('rotasi: belum ada kandidat siap:', safeErr(lastError) || 'semua cooldown');
        state.rotation = { lastAttemptAt: now(), lastError: safeErr(lastError) };
        saveState();
        return false;
    }

    async function tick() {
        if (running) return;
        running = true;
        try {
            const t = now();
            if (!state.lastApiRefreshAt || t - state.lastApiRefreshAt >= apiRefreshMs) {
                await refreshAllMachines();
            }
            if (state.needsRecovery || !state.activeId || !state.leaseId) {
                state.needsRecovery = true;
                if (!state.recovery) state.recovery = { reason: 'bootstrap', fromId: null, at: now(), attempts: 0 };
                await attemptRecovery();
                if (!state.needsRecovery) await reconcileStandbyNodes();
                saveState();
                return;
            }
            const activeId = state.activeId;
            const ans = state.nodes[activeId];
            if (state.activeIssue) {
                await performFailover(state.activeIssue.reason || 'issue mesin');
                if (!state.needsRecovery) await reconcileStandbyNodes();
                saveState();
                return;
            }
            const cfgOk = await ensureConfigPushed();
            if (now() - lastAppConfigSyncAt >= 60000) {
                lastAppConfigSyncAt = now();
                try {
                    await syncNodeAppConfig(activeId);
                } catch (err) {
                    log('sinkron app_config node aktif gagal:', safeErr(err));
                }
            }
            const hb = readHeartbeat(activeId);
            const tNow = now();
            const hbMatches = !!(hb
                && hb.nodeId === activeId
                && hb.leaseValid === true
                && hb.leaseId === state.leaseId
                && Number(hb.epoch) === Number(state.epoch)
                && Number(hb.lastSeenAt) >= (Number(state.leaseIssuedAt) || 0) - 2000);
            const lastSeen = hbMatches ? Number(hb.lastSeenAt) || 0 : 0;
            const ref = Math.max(lastSeen, Number(state.leaseIssuedAt) || 0, bootedAt);
            const fresh = tNow - ref <= heartbeatStaleMs;
            let healthy = fresh;
            let failReason = '';
            if (hbMatches && (!app.requireConnected || heartbeatConnected(hb))) {
                state.activeWaDownSince = 0;
                ans.svcActive = true;
                ans.health = 'online';
                ans.lastOnlineAt = Math.max(ans.lastOnlineAt || 0, Number(hb.lastSeenAt) || 0);
                if (!state.draining && ans.lastError && !ans.lastError.startsWith('failover:')) ans.lastError = '';
            } else if (hbMatches && app.requireConnected && !heartbeatConnected(hb)) {
                if (!state.activeWaDownSince) state.activeWaDownSince = tNow;
                if (tNow - state.activeWaDownSince > waDownGraceMs) {
                    healthy = false;
                    failReason = notConnectedReason;
                }
            } else if (!fresh) {
                healthy = false;
                failReason = ans?.status === STATUS.COOLDOWN ? 'cooldown' : 'heartbeat hilang';
            }
            if (healthy && tNow - (state.lastProbeAt || 0) >= probeIntervalMs) {
                state.lastProbeAt = tNow;
                const pr = await probeNodeSsh(activeId);
                if (pr.ok) {
                    ans.svcActive = pr.svcActive === true;
                    ans.health = 'online';
                    ans.lastOnlineAt = tNow;
                    if (pr.uptimeSec) ans.uptimeSec = pr.uptimeSec;
                } else if (pr.kind === 'cooldown') {
                    markNodeCooldown(activeId, pr.wakeAt || now() + 5 * 60 * 1000, 'SSH cooldown');
                    state.activeIssue = { kind: 'cooldown', wakeAt: state.nodes[activeId].cooldownUntil, reason: 'SSH cooldown', at: now() };
                    healthy = false;
                    failReason = 'SSH cooldown';
                } else {
                    ans.lastError = ('probe ssh: ' + (pr.error || 'offline')).slice(0, 160);
                    if (!fresh) {
                        healthy = false;
                        failReason = 'SSH offline & heartbeat hilang';
                    }
                }
                saveState();
            }
            if (!healthy) {
                await performFailover(failReason || 'heartbeat');
                if (!state.needsRecovery) await reconcileStandbyNodes();
                saveState();
                return;
            }
            const opencodeKey = `${activeId}|${state.leaseId}|${state.epoch}`;
            if (opencodeEnabled && cfgOk && state.opencodeLeaseKey !== opencodeKey && now() - (state.opencodeLeaseAttemptAt || 0) >= 15000) {
                state.opencodeLeaseAttemptAt = now();
                try {
                    await installOpencodeUnitOnNode(activeId);
                    await startOpencodeOnNode(activeId);
                    state.opencodeLeaseKey = opencodeKey;
                    log('OpenCode server dipastikan aktif di', activeId);
                } catch (err) {
                    log('OpenCode server gagal dipastikan aktif di', activeId, ':', safeErr(err));
                }
                saveState();
            }
            if (cfgOk && tNow - (state.lastSnapshotAttemptAt || 0) >= snapshotIntervalMs) {
                state.lastSnapshotAttemptAt = tNow;
                try {
                    const cap = await captureSnapshot(activeId, { force: false, reason: 'periodic', store: true });
                    if (cap.changed) log('snapshot periodik tersimpan:', String(cap.sha256).slice(0, 12), cap.bytes, 'byte');
                } catch (err) {
                    log('snapshot periodik gagal:', safeErr(err));
                }
                saveState();
            }
            const rotationDue = state.shiftEndsAt > 0 && now() >= state.shiftEndsAt;
            if (rotationDue && (!state.rotationRetryAt || now() >= state.rotationRetryAt)) {
                const rotated = await performRotation();
                if (!rotated && state.activeId && state.leaseId) {
                    state.rotationRetryAt = now() + rotationRetryMs;
                    saveState();
                }
            }
            await reconcileStandbyNodes();
            saveState();
        } catch (err) {
            log('tick error:', safeErr(err));
        } finally {
            running = false;
        }
    }

    function start({ loop = true } = {}) {
        bootedAt = now();
        if (state.activeId && state.leaseId) {
            state.needsRecovery = false;
        } else {
            state.needsRecovery = true;
            if (!state.recovery) state.recovery = { reason: 'bootstrap', fromId: null, at: now(), attempts: 0 };
        }
        saveState();
        if (loop) {
            timer = setInterval(() => { tick().catch((err) => log('tick error:', safeErr(err))); }, tickMs);
            tick().catch((err) => log('tick error:', safeErr(err)));
        }
    }

    function stop() {
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
    }

    return {
        start,
        stop,
        tick,
        rotateTo: async (targetId) => {
            if (!nodeById.has(targetId)) throw new Error(`Node tidak dikenal: ${targetId}`);
            if (state.activeId === targetId && state.leaseId) {
                log('Node', targetId, 'sudah aktif.');
                return true;
            }
            if (!state.activeId || !state.leaseId) {
                state.needsRecovery = true;
                state.recovery = { reason: 'manual-activate', fromId: null, at: now(), attempts: 0 };
                saveState();
                return await attemptRecovery(targetId);
            }
            state.rotation = { targetId, startedAt: now() };
            saveState();
            return await performRotation(targetId);
        },
        getState: () => JSON.parse(JSON.stringify(state)),
        _internal: { buildPoolState, readHeartbeat, readTunnelUrl, candidateOrder, performRotation, syncNodeRuntimeFiles, verifyRuntimeMirror },
    };
}

function parseCliOptions(argv) {
    const opts = { action: '', target: '', appConfigPath: '', profileId: '', dataDir: '', remoteDir: '' };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--config' && argv[i + 1]) opts.appConfigPath = argv[++i];
        else if (a === '--profile' && argv[i + 1]) opts.profileId = argv[++i];
        else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
        else if (a === '--remote-dir' && argv[i + 1]) opts.remoteDir = argv[++i];
        else rest.push(a);
    }
    opts.action = rest[0] || '';
    opts.target = rest[1] || '';
    return opts;
}

async function main() {
    const cli = parseCliOptions(process.argv.slice(2));
    const action = cli.action;
    const target = cli.target;
    const supervisor = createColdSupervisor({
        logger: (...args) => console.log(...args),
        appConfigPath: cli.appConfigPath || undefined,
        profileId: cli.profileId || undefined,
        dataDir: cli.dataDir || undefined,
        remoteDir: cli.remoteDir || undefined,
    });
    if (action === 'rotate' && target) {
        console.log(`[supervisor] Melakukan rotasi ke node ${target}...`);
        const ok = await supervisor.rotateTo(target);
        console.log(`[supervisor] Hasil rotasi ke ${target}:`, ok ? 'SUKSES' : 'GAGAL');
        process.exit(ok ? 0 : 1);
    }
    supervisor.start({ loop: true });
    const shutdown = (sig) => {
        console.log(new Date().toISOString(), '[supervisor] berhenti (', sig, ')');
        supervisor.stop();
        setTimeout(() => process.exit(0), 250);
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('unhandledRejection', (err) => console.error('[supervisor] unhandledRejection:', safeErr(err)));
    process.on('uncaughtException', (err) => console.error('[supervisor] uncaughtException:', safeErr(err)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
    main().catch((err) => {
        console.error('[supervisor] fatal:', safeErr(err));
        process.exit(1);
    });
}

export default { createColdSupervisor, createSsh, DEFAULT_NODES, STATUS };
