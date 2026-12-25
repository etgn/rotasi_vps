// ===== insta_pool.js — Pool 4 Instabox + Sync Hub via vps-bot =====
// - Rotasi shift 6 jam (default), persiapan handover/overlap 20 menit (15-30m).
// - Failover otomatis saat node AKTIF COOLDOWN/OFFLINE.
// - Sinkronisasi data lewat hub vps-bot: pull AKTIF -> hub -> push STANDBY
//   (allow-list: /data/workspace dan /data/home/insta_state; DILARANG
//   menyentuh auth_info_baileys/.env/bot.db/sesi WhatsApp).
// - Status: AKTIF / STANDBY / COOLDOWN / OFFLINE (dibaca .sv via state file).

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn, execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_NODES = [
    { id: 'vps-insta', sshHost: 'vps-insta', label: 'Instabox 1' },
    { id: 'vps-insta-2', sshHost: 'vps-insta-2', label: 'Instabox 2' },
    { id: 'vps-insta-3', sshHost: 'vps-insta-3', label: 'Instabox 3' },
    { id: 'vps-insta-4', sshHost: 'vps-insta-4', label: 'Instabox 4' },
];

export const STATUS = {
    AKTIF: 'AKTIF',
    STANDBY: 'STANDBY',
    COOLDOWN: 'COOLDOWN',
    OFFLINE: 'OFFLINE',
};

const DEFAULT_SHIFT_MS = 6 * 60 * 60 * 1000;
const DEFAULT_OVERLAP_MS = 20 * 60 * 1000; // di dalam rentang 15-30 menit
const DEFAULT_HEALTH_INTERVAL_MS = 60 * 1000;
const DEFAULT_SYNC_INTERVAL_MS = 2 * 60 * 1000;
const DEFAULT_TICK_INTERVAL_MS = 15 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 15 * 1000;
const DEFAULT_SYNC_TIMEOUT_MS = 120 * 1000;
const MAX_TAR_BYTES = 64 * 1024 * 1024;
const DENY_BASENAMES = new Set([
    '.env', 'bot.db', 'creds.json', 'auth_info_baileys', 'auth_info', 'sv_runtime',
    'agent_token', 'internal_token', 'token_secret', 'owner_password', 'agent_config.json',
]);
const ALLOWED_SYNC_ROOTS = ['data/workspace', 'data/home/insta_state'];
const SYNC_SUBDIRS = ['data/workspace', 'data/home/insta_state'];

export class PoolRemoteError extends Error {
    constructor(kind, message, extra = {}) {
        super(message);
        this.name = 'PoolRemoteError';
        this.kind = kind;
        this.code = extra.code;
        this.wakeAt = extra.wakeAt || 0;
        this.stderr = extra.stderr || '';
    }
}

function nowDefault() { return Date.now(); }
function iso(ts) { try { return new Date(ts).toISOString(); } catch { return ''; } }
function truncate(text, max = 180) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

export function parseCooldownMessage(text) {
    const s = String(text || '');
    if (!/cool(?:ing)?\s+it\s+down|free\s+plan.{0,40}cool|cooling.{0,40}free\s+plan/i.test(s)) {
        return { matched: false, wakeAt: 0 };
    }
    const m = s.match(/wake\s+again\s+at\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+(?:Z|[+-][0-9]{2}:?[0-9]{2})?)/i)
        || s.match(/wake\s+again\s+at\s+(\S+)/i);
    if (!m) return { matched: true, wakeAt: 0 };
    const ts = Date.parse(m[1]);
    return { matched: true, wakeAt: Number.isFinite(ts) ? ts : 0 };
}

export function classifySshFailure(stderr, code, extra = {}) {
    const text = `${stderr || ''}\n${extra.stdout || ''}\n${extra.message || ''}`;
    const cooldown = parseCooldownMessage(text);
    if (cooldown.matched) return { kind: 'cooldown', wakeAt: cooldown.wakeAt };
    if (extra.timedOut) return { kind: 'offline' };
    const codeNum = Number(code);
    if (codeNum === 255 || codeNum === 124) return { kind: 'offline' };
    if (/channel 0:\s*open failed|Connection\s+(?:timed\s*out|refused|reset|closed|to\s+\S+\s+closed)|No route to host|Network is unreachable|Could not resolve hostname|kex_exchange_identification|Operation timed out|Broken pipe|Host key verification failed/i.test(text)) {
        return { kind: 'offline' };
    }
    return null;
}

// strict=true dipakai saat retry operasi: hanya error transport (ssh exit 255 /
// timeout / cooldown) yang dianggap node bermasalah; error command remote (exit 1)
// tidak boleh memicu failover/retry.
export function classifyRemoteError(err, { strict = false } = {}) {
    if (!err || err.kind === 'nosnapshot') return null;
    if (err.name === 'PoolRemoteError') return { kind: err.kind, wakeAt: err.wakeAt || 0, message: err.message };
    if (err.code === 'CANCELLED') return null;
    const codeNum = Number(err.code);
    const combined = `${err.stderr || ''}\n${err.stdout || ''}\n${err.message || ''}`;
    const cooldown = parseCooldownMessage(combined);
    if (cooldown.matched) return { kind: 'cooldown', wakeAt: cooldown.wakeAt, message: truncate(err.stderr || err.message || String(err), 160) };
    if (strict) {
        const transportFail = codeNum === 255 || (err.killed === true && Boolean(err.signal));
        if (!transportFail) return null;
        return { kind: 'offline', wakeAt: 0, message: truncate(err.stderr || err.message || String(err), 160) };
    }
    const info = classifySshFailure(err.stderr || '', err.code, {
        stdout: err.stdout || '',
        message: err.message || '',
        timedOut: err.killed === true && !err.signal ? true : false,
    });
    if (!info) return null;
    return { ...info, message: truncate(err.stderr || err.message || String(err), 160) };
}

// ---------- SSH / sync primitives ----------

export function runSsh({ sshConfig, sshHost, command, timeoutMs = 15000, input = null, maxBuffer = 4 * 1024 * 1024 }) {
    return new Promise((resolve) => {
        const args = [
            '-F', sshConfig,
            '-o', 'BatchMode=yes',
            '-o', 'ConnectTimeout=8',
            '-o', 'StrictHostKeyChecking=no',
            '-o', 'UserKnownHostsFile=/dev/null',
            '-o', 'LogLevel=ERROR',
            sshHost,
            command,
        ];
        let child;
        try {
            child = spawn('ssh', args, { stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
        } catch (err) {
            resolve({ code: -1, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: String(err?.message || err), timedOut: false, spawnError: err });
            return;
        }
        const outChunks = [];
        const errChunks = [];
        let outLen = 0;
        let errLen = 0;
        let timedOut = false;
        let settled = false;
        const finish = (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const stdoutBuffer = Buffer.concat(outChunks);
            resolve({ code, stdout: stdoutBuffer.toString('utf8'), stdoutBuffer, stderr: Buffer.concat(errChunks).toString('utf8'), timedOut });
        };
        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill('SIGKILL'); } catch {}
        }, timeoutMs);
        child.stdout.on('data', (d) => {
            if (outLen + d.length > maxBuffer) return;
            outLen += d.length;
            outChunks.push(d);
        });
        child.stderr.on('data', (d) => {
            if (errLen >= 256 * 1024) return;
            const piece = errLen + d.length > 256 * 1024 ? d.subarray(0, 256 * 1024 - errLen) : d;
            errLen += piece.length;
            errChunks.push(piece);
        });
        child.stdout.on('error', () => {});
        child.stderr.on('error', () => {});
        child.on('error', (err) => {
            errChunks.push(Buffer.from(String(err?.message || err)));
            finish(-1);
        });
        child.on('close', (code) => finish(code == null ? -1 : code));
        if (input != null) {
            try {
                child.stdin.on('error', () => {});
                child.stdin.end(input);
            } catch {}
        }
    });
}

const PROBE_COMMAND = [
    `printf 'SVOK|%s|%s|%s\\n' "$(hostname)" "$(cut -d. -f1 /proc/uptime)" "$(systemctl is-active sv-agent 2>/dev/null || true)"`,
    `if [ -x /data/home/venv/bin/python ] && [ -f /data/workspace/videoworker/sodl.py ] && command -v ffmpeg >/dev/null 2>&1; then echo 'SVWORKER|yes'; else echo 'SVWORKER|no'; fi`,
].join('; ');

export function parseProbeOutput(stdout) {
    let hostname = '';
    let uptimeSec = 0;
    let svcActive = false;
    let workerReady = false;
    let ok = false;
    for (const rawLine of String(stdout || '').split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('SVOK|')) {
            const [, host = '', up = '', svc = ''] = line.split('|');
            hostname = host;
            uptimeSec = Math.max(0, Math.round(Number(up) || 0));
            svcActive = svc.trim() === 'active';
            ok = true;
        } else if (line.startsWith('SVWORKER|')) {
            workerReady = line.slice('SVWORKER|'.length).trim() === 'yes';
        }
    }
    if (!ok) return null;
    return { hostname, uptimeSec, svcActive, workerReady };
}

function runSync(cmd, args, opts = {}) {
    try {
        const out = execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
        return { code: 0, stdout: out, stderr: '' };
    } catch (err) {
        return { code: err?.status ?? 1, stdout: String(err?.stdout || ''), stderr: String(err?.stderr || err?.message || err) };
    }
}

export function safeExtractTar(tarFile, destDir) {
    // Pastikan arsip hanya berisi path allow-list, tanpa symlink/traversal/file terlarang.
    const check = runSync('tar', ['-tzf', tarFile]);
    if (check.code !== 0) throw new Error(`gagal membaca arsip: ${truncate(check.stderr, 160)}`);
    const verbose = runSync('tar', ['-tvzf', tarFile]);
    if (verbose.code !== 0) throw new Error(`gagal memeriksa arsip: ${truncate(verbose.stderr, 160)}`);
    const verboseTypes = new Map();
    for (const line of String(verbose.stdout || '').split('\n')) {
        if (!line.trim()) continue;
        // Format umum GNU tar: "<mode> ... <tanggal> <nama>"
        const m = line.match(/^(\S+)\s+.*?\s(\S+)(?:\s->\s|\s link to\s)?.*$/);
        void m;
        const parts = line.split(/\s+/);
        const name = parts.slice(5).join(' ').replace(/\s->.*$/, '').replace(/\s+link to .*$/, '');
        verboseTypes.set(name.replace(/^\.\//, '').replace(/\/+$/, ''), line[0]);
    }
    const entries = String(check.stdout || '').split('\n').map((x) => x.trim()).filter(Boolean);
    for (const entry of entries) {
        const normalized = entry.replace(/^\.\//, '').replace(/\/+$/, '');
        const base = normalized.split('/').filter(Boolean).pop() || '';
        if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) {
            throw new Error('arsip berisi path tidak aman');
        }
        const type = verboseTypes.get(normalized);
        if (type === 'l' || type === 'h') throw new Error(`arsip berisi symlink/hardlink: ${normalized.slice(0, 80)}`);
        const allowed = ALLOWED_SYNC_ROOTS.some((root) => normalized === root || normalized.startsWith(`${root}/`))
            || normalized === 'data' || normalized === 'data/home';
        if (!allowed) throw new Error(`path di luar allow-list: ${normalized.slice(0, 120)}`);
        if (DENY_BASENAMES.has(base)) throw new Error(`file terlarang di arsip: ${base}`);
    }
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    const res = runSync('tar', ['-xzf', tarFile, '-C', destDir, '--no-same-owner', '--no-same-permissions']);
    if (res.code !== 0) throw new Error(`gagal ekstrak arsip: ${truncate(res.stderr, 160)}`);
    for (const sub of SYNC_SUBDIRS) fs.mkdirSync(path.join(destDir, sub), { recursive: true });
    // Cek akhir: tidak boleh ada symlink atau file terlarang.
    const files = listFilesRecursive(path.join(destDir, 'data', 'workspace'));
    for (const f of files) {
        if (DENY_BASENAMES.has(f.name)) throw new Error(`file terlarang: ${f.name}`);
        if (fs.lstatSync(f.abs).isSymbolicLink()) throw new Error(`symlink terlarang: ${f.rel}`);
    }
    const stateFiles = listFilesRecursive(path.join(destDir, 'data', 'home', 'insta_state'));
    for (const f of stateFiles) {
        if (DENY_BASENAMES.has(f.name)) throw new Error(`file terlarang: ${f.name}`);
        if (fs.lstatSync(f.abs).isSymbolicLink()) throw new Error(`symlink terlarang: ${f.rel}`);
    }
}

function listFilesRecursive(rootDir) {
    const out = [];
    const walk = (dir, rel) => {
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
            const abs = path.join(dir, ent.name);
            const relPath = rel ? `${rel}/${ent.name}` : ent.name;
            if (DENY_BASENAMES.has(ent.name)) continue;
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) walk(abs, relPath);
            else if (ent.isFile()) out.push({ abs, rel: relPath, name: ent.name });
        }
    };
    walk(rootDir, '');
    out.sort((a, b) => a.rel.localeCompare(b.rel));
    return out;
}

function computeRevisionAndFiles(snapshotDir) {
    const files = [];
    const roots = [
        ['workspace', path.join(snapshotDir, 'data', 'workspace'), 'data/workspace'],
        ['state', path.join(snapshotDir, 'data', 'home', 'insta_state'), 'data/home/insta_state'],
    ];
    for (const [, dir, prefix] of roots) {
        if (!fs.existsSync(dir)) continue;
        for (const f of listFilesRecursive(dir)) {
            const st = fs.lstatSync(f.abs);
            if (!st.isFile() || st.isSymbolicLink()) continue;
            const buf = fs.readFileSync(f.abs);
            const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
            files.push({ path: `${prefix}/${f.rel}`, sha256, size: buf.length });
        }
    }
    // Urutan bytewise (LC_ALL=C) agar sama dengan sort -z di remote (sha256sum).
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const h = crypto.createHash('sha256');
    const d = crypto.createHash('sha256');
    for (const f of files) {
        h.update(`${f.path}\0${f.sha256}\0`);
        d.update(`${f.sha256}  ${f.path}\n`);
    }
    return { revision: h.digest('hex').slice(0, 24), digest: d.digest('hex'), files };
}

function readManifestFile(hubDir) {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(hubDir, 'manifest.json'), 'utf8'));
        if (parsed && typeof parsed.revision === 'string') return parsed;
    } catch {}
    return null;
}

export function hubHasSnapshot(hubDir) {
    const m = readManifestFile(hubDir);
    return !!(m && fs.existsSync(path.join(hubDir, 'snapshot', 'data')));
}

const REMOTE_PULL_CMD = `mkdir -p /data/workspace /data/home/insta_state && cd / && tar -czf - --exclude='.env' --exclude='auth_info_baileys' --exclude='bot.db' --exclude='creds.json' --exclude='sv_runtime' --exclude='node_modules' data/workspace data/home/insta_state`;
const REMOTE_PUSH_CMD = `mkdir -p /data/workspace /data/home/insta_state && cd / && tar -xzf - --no-same-owner --no-same-permissions`;
const REMOTE_DIGEST_CMD = `cd / && find data/workspace data/home/insta_state -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum`;

export function createHubSync({ hubDir, sshConfig, logger }) {
    const log = logger || (() => {});
    const tmpTar = path.join(hubDir, '.pull.tmp.tar.gz');
    const tmpSnap = path.join(hubDir, 'snapshot.tmp');

    function ensureDirs() {
        fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(hubDir, 0o700); } catch {}
    }

    async function pullFromNode(node) {
        ensureDirs();
        const res = await runSsh({
            sshConfig,
            sshHost: node.sshHost,
            command: REMOTE_PULL_CMD,
            timeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
            maxBuffer: MAX_TAR_BYTES,
        });
        if (res.code !== 0) {
            const fail = classifySshFailure(res.stderr, res.code, { stdout: res.stdout, timedOut: res.timedOut, message: res.spawnError?.message });
            if (fail?.kind === 'cooldown') throw new PoolRemoteError('cooldown', `pull ${node.id} gagal: cooldown`, { code: res.code, wakeAt: fail.wakeAt, stderr: res.stderr });
            if (fail?.kind === 'offline') throw new PoolRemoteError('offline', `pull ${node.id} gagal: ${truncate(res.stderr, 140)}`, { code: res.code, stderr: res.stderr });
            throw new Error(`pull ${node.id} gagal (exit ${res.code}): ${truncate(res.stderr, 140)}`);
        }
        fs.writeFileSync(tmpTar, res.stdoutBuffer, { mode: 0o600 });
        try {
            safeExtractTar(tmpTar, tmpSnap);
            const { revision, digest, files } = computeRevisionAndFiles(tmpSnap);
            const prev = path.join(hubDir, 'snapshot.prev');
            const cur = path.join(hubDir, 'snapshot');
            fs.rmSync(prev, { recursive: true, force: true });
            if (fs.existsSync(cur)) fs.renameSync(cur, prev);
            fs.renameSync(tmpSnap, cur);
            fs.rmSync(prev, { recursive: true, force: true });
            const manifest = {
                revision,
                digest,
                source: node.id,
                pulledAt: Date.now(),
                filesCount: files.length,
                files,
            };
            const tmpManifest = path.join(hubDir, 'manifest.json.tmp');
            fs.writeFileSync(tmpManifest, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
            fs.renameSync(tmpManifest, path.join(hubDir, 'manifest.json'));
            return { revision, digest, filesCount: files.length, pulledAt: manifest.pulledAt };
        } finally {
            fs.rmSync(tmpTar, { force: true });
            fs.rmSync(tmpSnap, { recursive: true, force: true });
        }
    }

    async function pushToNode(node) {
        ensureDirs();
        const manifest = readManifestFile(hubDir);
        const snap = path.join(hubDir, 'snapshot');
        if (!manifest || !fs.existsSync(snap)) throw new PoolRemoteError('nosnapshot', 'snapshot hub belum tersedia');
        const outTar = path.join(hubDir, '.push.tmp.tar.gz');
        try {
            for (const sub of SYNC_SUBDIRS) {
                const files = listFilesRecursive(path.join(snap, sub));
                for (const f of files) {
                    if (DENY_BASENAMES.has(f.name)) throw new Error(`file terlarang di snapshot: ${f.name}`);
                    if (fs.lstatSync(f.abs).isSymbolicLink()) throw new Error(`symlink terlarang di snapshot: ${f.rel}`);
                }
            }
            const mk = runSync('tar', ['-czf', outTar, '-C', snap, ...SYNC_SUBDIRS]);
            if (mk.code !== 0) throw new Error(`gagal membuat tar push: ${truncate(mk.stderr, 140)}`);
            const buf = fs.readFileSync(outTar);
            const res = await runSsh({
                sshConfig,
                sshHost: node.sshHost,
                command: REMOTE_PUSH_CMD,
                timeoutMs: DEFAULT_SYNC_TIMEOUT_MS,
                input: buf,
            });
            if (res.code !== 0) {
                const fail = classifySshFailure(res.stderr, res.code, { stdout: res.stdout, timedOut: res.timedOut, message: res.spawnError?.message });
                if (fail?.kind === 'cooldown') throw new PoolRemoteError('cooldown', `push ${node.id} gagal: cooldown`, { code: res.code, wakeAt: fail.wakeAt, stderr: res.stderr });
                if (fail?.kind === 'offline') throw new PoolRemoteError('offline', `push ${node.id} gagal: ${truncate(res.stderr, 140)}`, { code: res.code, stderr: res.stderr });
                throw new Error(`push ${node.id} gagal (exit ${res.code}): ${truncate(res.stderr, 140)}`);
            }
            // Verifikasi isi file di remote dengan digest yang sama seperti manifest.
            const check = await runSsh({
                sshConfig,
                sshHost: node.sshHost,
                command: REMOTE_DIGEST_CMD,
                timeoutMs: 30000,
            });
            if (check.code !== 0) throw new Error(`verifikasi ${node.id} gagal: ${truncate(check.stderr, 140)}`);
            const remoteDigest = String(check.stdout || '').trim().split(/\s+/)[0] || '';
            if (manifest.digest && remoteDigest && remoteDigest !== manifest.digest) {
                throw new Error(`verifikasi checksum ${node.id} tidak cocok`);
            }
            return { revision: manifest.revision, digest: manifest.digest, pushedAt: Date.now() };
        } finally {
            fs.rmSync(outTar, { force: true });
        }
    }

    return { pullFromNode, pushToNode, readManifest: () => readManifestFile(hubDir) };
}

// ---------- Pool ----------

export function createInstaPool(options = {}) {
    const now = options.now || nowDefault;
    const log = options.logger || ((...args) => console.log(new Date().toISOString(), '[insta-pool]', ...args));
    const nodes = (options.nodes || DEFAULT_NODES).map((n) => ({ ...n }));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const shiftMs = Math.max(60 * 1000, Number(options.shiftMs ?? DEFAULT_SHIFT_MS));
    const overlapMs = Math.max(0, Number(options.overlapMs ?? DEFAULT_OVERLAP_MS));
    const healthIntervalMs = Math.max(1000, Number(options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS));
    const syncIntervalMs = Math.max(10 * 1000, Number(options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS));
    const tickIntervalMs = Math.max(1000, Number(options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS));
    const sshConfig = options.sshConfig || process.env.INSTA_POOL_SSH_CONFIG || path.join(process.env.HOME || '/root', '.ssh', 'config');
    const hubDir = options.hubDir || process.env.INSTA_POOL_HUB_DIR || path.join(MODULE_DIR, 'insta_hub');
    const stateFile = options.stateFile || process.env.INSTA_POOL_STATE_FILE || path.join(MODULE_DIR, 'sv_runtime', 'insta_pool_state.json');
    const persist = options.persist !== false;
    const hubSync = options.hubSync || createHubSync({ hubDir, sshConfig, logger: log });

    const probeFn = options.probeFn || (async (node) => {
        const res = await runSsh({
            sshConfig,
            sshHost: node.sshHost,
            command: PROBE_COMMAND,
            timeoutMs: Number(options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
        });
        if (res.code === 0) {
            const parsed = parseProbeOutput(res.stdout);
            if (parsed) return { ok: true, ...parsed };
        }
        const fail = classifySshFailure(res.stderr, res.code, { stdout: res.stdout, timedOut: res.timedOut, message: res.spawnError?.message });
        if (fail?.kind === 'cooldown') return { ok: false, kind: 'cooldown', wakeAt: fail.wakeAt, stderr: res.stderr };
        return { ok: false, kind: 'offline', stderr: res.stderr || res.spawnError?.message || `exit ${res.code}` };
    });
    const customPull = options.pullFn || null;
    const customPush = options.pushFn || null;
    const pullFn = customPull || ((nodeId) => hubSync.pullFromNode(nodeById.get(nodeId)));
    const pushFn = customPush || ((nodeId) => hubSync.pushToNode(nodeById.get(nodeId)));
    const hasSnapshotFn = options.hasSnapshotFn || (() => {
        if (customPull || customPush) return true; // fake hub untuk pengujian
        return hubHasSnapshot(hubDir);
    });
    const readManifestFn = options.readManifestFn || (() => (customPull || customPush ? null : hubSync.readManifest()));

    const leases = new Map(); // nodeId -> jumlah operasi aktif
    let state = loadState();
    let timer = null;
    let started = false;
    let stopped = false;
    let queue = Promise.resolve();
    let tickRunning = null;

    function exclusive(fn) {
        const run = queue.then(fn, fn);
        queue = run.then(() => {}, () => {});
        return run;
    }

    function freshNodeState(base) {
        return {
            id: base.id,
            sshHost: base.sshHost,
            label: base.label || base.id,
            hostname: '',
            health: 'unknown', // online | cooldown | offline | unknown
            status: STATUS.OFFLINE,
            lastCheckedAt: 0,
            lastOnlineAt: 0,
            cooldownUntil: 0,
            uptimeSec: 0,
            svcActive: false,
            workerReady: false,
            lastError: '',
            syncRevision: '',
            lastPulledAt: 0,
            lastPushedAt: 0,
        };
    }

    function loadState() {
        let loaded = null;
        if (persist) {
            try {
                const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                if (raw && raw.version === 1 && raw.nodes && typeof raw.nodes === 'object') loaded = raw;
            } catch {}
        }
        const st = {
            version: 1,
            updatedAt: now(),
            activeId: loaded?.activeId && nodeById.has(loaded.activeId) ? loaded.activeId : null,
            draining: loaded?.draining && nodeById.has(loaded.draining.id) ? loaded.draining : null,
            shiftStartedAt: Number(loaded?.shiftStartedAt) || 0,
            shiftEndsAt: Number(loaded?.shiftEndsAt) || 0,
            prep: loaded?.prep || null,
            lastHandover: loaded?.lastHandover || null,
            overlapWaiting: !!loaded?.overlapWaiting,
            nodes: {},
            sync: {
                revision: '',
                digest: '',
                lastPullAt: 0,
                lastPulledFrom: '',
                lastError: '',
                ...(loaded?.sync || {}),
            },
            config: { shiftMs, overlapMs, healthIntervalMs, syncIntervalMs },
        };
        for (const base of nodes) {
            const prev = loaded?.nodes?.[base.id] || {};
            st.nodes[base.id] = { ...freshNodeState(base), ...prev, id: base.id, sshHost: base.sshHost, label: base.label || prev.label || base.id };
        }
        return st;
    }

    function persistState() {
        if (!persist) return;
        try {
            fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
            const tmp = `${stateFile}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
            fs.renameSync(tmp, stateFile);
        } catch (err) {
            log('gagal tulis state:', truncate(err?.message || err, 140));
        }
    }

    function workerReady(nodeState) {
        return !!(nodeState && nodeState.health === 'online' && nodeState.workerReady !== false);
    }

    function recomputeStatuses(t = now()) {
        for (const base of nodes) {
            const n = state.nodes[base.id];
            if (n.health === 'online') {
                if (state.activeId === base.id || state.draining?.id === base.id) n.status = STATUS.AKTIF;
                else n.status = STATUS.STANDBY;
            } else if (n.health === 'cooldown') {
                n.status = STATUS.COOLDOWN;
                if (n.cooldownUntil && n.cooldownUntil <= t) {
                    // waktu wake sudah lewat; tetap COOLDOWN sampai probe berikutnya sukses
                    n.status = STATUS.COOLDOWN;
                }
            } else {
                n.status = STATUS.OFFLINE;
            }
        }
    }

    function orderedAfter(fromId) {
        const ids = nodes.map((n) => n.id);
        const idx = ids.indexOf(fromId);
        if (idx === -1) return ids.slice();
        const ordered = [];
        for (let i = 1; i < ids.length; i++) ordered.push(ids[(idx + i) % ids.length]);
        return ordered;
    }

    function pickHealthyCandidate(exclude = [], startAfter = null) {
        const excluded = new Set(exclude);
        const base = startAfter || state.activeId || exclude[0] || null;
        for (const id of orderedAfter(base)) {
            if (excluded.has(id)) continue;
            if (workerReady(state.nodes[id])) return id;
        }
        for (const candidate of nodes) {
            if (excluded.has(candidate.id)) continue;
            if (workerReady(state.nodes[candidate.id])) return candidate.id;
        }
        return null;
    }

    async function probeNode(node, t) {
        const ns = state.nodes[node.id];
        let result;
        try {
            result = await probeFn({ ...node });
        } catch (err) {
            const cls = classifyRemoteError(err);
            result = { ok: false, kind: cls?.kind === 'cooldown' ? 'cooldown' : 'offline', wakeAt: cls?.wakeAt || 0, stderr: err?.message || String(err) };
        }
        ns.lastCheckedAt = t;
        if (result && result.ok) {
            const changed = ns.health !== 'online';
            ns.health = 'online';
            ns.hostname = result.hostname || ns.hostname || '';
            ns.uptimeSec = Number(result.uptimeSec) || 0;
            ns.svcActive = !!result.svcActive;
            ns.workerReady = result.workerReady !== false;
            ns.lastOnlineAt = t;
            ns.cooldownUntil = 0;
            ns.lastError = '';
            if (changed) log(`${node.id} online${ns.hostname ? ` (${ns.hostname})` : ''}${ns.workerReady ? '' : ' · worker belum lengkap'}`);
        } else if (result && result.kind === 'cooldown') {
            const wakeAt = Number(result.wakeAt) || 0;
            ns.health = 'cooldown';
            ns.cooldownUntil = wakeAt > t ? wakeAt : t + 60 * 1000;
            ns.lastError = `cooldown sampai ${iso(ns.cooldownUntil)}`;
            log(`${node.id} COOLDOWN sampai ${iso(ns.cooldownUntil)}`);
        } else {
            const changed = ns.health !== 'offline';
            ns.health = 'offline';
            ns.cooldownUntil = 0;
            ns.lastError = truncate(result?.stderr || 'SSH gagal', 160);
            if (changed) log(`${node.id} OFFLINE: ${ns.lastError}`);
        }
        return result;
    }

    async function probeDue(t, force = false) {
        const due = [];
        for (const base of nodes) {
            const ns = state.nodes[base.id];
            if (!force) {
                if (ns.health === 'cooldown' && ns.cooldownUntil > t) continue;
                if (ns.health === 'cooldown' && ns.cooldownUntil <= t) {
                    if (ns.lastCheckedAt && t - ns.lastCheckedAt < 15 * 1000) continue;
                } else if (ns.health !== 'cooldown' && ns.health !== 'unknown' && ns.lastCheckedAt && t - ns.lastCheckedAt < healthIntervalMs) {
                    continue;
                }
            }
            due.push(base);
        }
        if (!due.length) return;
        await Promise.all(due.map((base) => probeNode(base, t)));
    }

    function setNodeFailure(nodeId, info, t) {
        const ns = state.nodes[nodeId];
        if (!ns) return;
        ns.lastCheckedAt = t;
        if (info?.kind === 'cooldown') {
            const wakeAt = Number(info.wakeAt) || 0;
            ns.health = 'cooldown';
            ns.cooldownUntil = wakeAt > t ? wakeAt : t + 60 * 1000;
            ns.lastError = `cooldown sampai ${iso(ns.cooldownUntil)}`;
            log(`${nodeId} COOLDOWN (dari operasi) sampai ${iso(ns.cooldownUntil)}`);
        } else {
            ns.health = 'offline';
            ns.cooldownUntil = 0;
            ns.lastError = truncate(info?.message || info?.stderr || 'operasi gagal', 160);
            log(`${nodeId} OFFLINE (dari operasi): ${ns.lastError}`);
        }
    }

    function recordPull(activeId, res, t) {
        if (res?.revision) state.sync.revision = res.revision;
        if (res?.digest) state.sync.digest = res.digest;
        state.sync.lastPullAt = t;
        state.sync.lastPulledFrom = activeId;
        state.sync.lastError = '';
        state.nodes[activeId].lastPulledAt = t;
    }

    async function prepareHandover(targetId, t) {
        const activeId = state.activeId;
        const target = state.nodes[targetId];
        if (!target || target.health !== 'online') return false;
        if (state.prep && state.prep.candidateId === targetId && state.prep.ready) return true;
        let pulled = false;
        if (activeId && activeId !== targetId && state.nodes[activeId]?.health === 'online') {
            try {
                const res = await pullFn(activeId);
                recordPull(activeId, res, t);
                pulled = true;
            } catch (err) {
                const cls = classifyRemoteError(err);
                if (cls?.kind === 'cooldown' || cls?.kind === 'offline') setNodeFailure(activeId, { ...cls, message: err?.message }, t);
                state.sync.lastError = `pull ${activeId}: ${truncate(err?.message || err, 140)}`;
                log('pull pra-handover gagal:', state.sync.lastError);
            }
        }
        if (hasSnapshotFn()) {
            try {
                const res = await pushFn(targetId);
                target.lastPushedAt = t;
                target.syncRevision = res?.revision || state.sync.revision || '';
                state.sync.lastError = '';
            } catch (err) {
                const cls = classifyRemoteError(err);
                if (cls?.kind === 'cooldown' || cls?.kind === 'offline') setNodeFailure(targetId, { ...cls, message: err?.message }, t);
                state.sync.lastError = `push ${targetId}: ${truncate(err?.message || err, 140)}`;
                log('push pra-handover gagal:', state.sync.lastError);
                return false;
            }
        } else if (!pulled) {
            log('hub belum punya snapshot; handover tanpa push data');
        }
        const manifest = hasSnapshotFn() ? readManifestFn() : null;
        state.prep = {
            candidateId: targetId,
            ready: true,
            syncedAt: t,
            revision: manifest?.revision || state.sync.revision || '',
        };
        state.overlapWaiting = false;
        log(`kandidat handover siap: ${targetId} (dari AKTIF ${activeId || '-'})`);
        return true;
    }

    async function promoteTo(targetId, mode, t, extra = {}) {
        const target = state.nodes[targetId];
        if (!target || target.health !== 'online') return false;
        const { fromId: explicitFrom, ...handoverExtra } = extra;
        const oldId = explicitFrom !== undefined ? explicitFrom : state.activeId;
        let pulled = false;
        if (oldId && oldId !== targetId) {
            const oldNs = state.nodes[oldId];
            if (oldNs && oldNs.health === 'online') {
                try {
                    const res = await pullFn(oldId);
                    recordPull(oldId, res, t);
                    pulled = true;
                } catch (err) {
                    const cls = classifyRemoteError(err);
                    if (cls?.kind === 'cooldown' || cls?.kind === 'offline') setNodeFailure(oldId, { ...cls, message: err?.message }, t);
                    state.sync.lastError = `pull ${oldId}: ${truncate(err?.message || err, 140)}`;
                    log('pull handover gagal:', state.sync.lastError);
                }
            }
        }
        if (hasSnapshotFn()) {
            try {
                const res = await pushFn(targetId);
                target.lastPushedAt = t;
                target.syncRevision = res?.revision || state.sync.revision || '';
                state.sync.lastError = '';
            } catch (err) {
                const cls = classifyRemoteError(err);
                if (cls?.kind === 'cooldown' || cls?.kind === 'offline') setNodeFailure(targetId, { ...cls, message: err?.message }, t);
                state.sync.lastError = `push ${targetId}: ${truncate(err?.message || err, 140)}`;
                log('push promosi gagal:', state.sync.lastError);
                return false;
            }
        }
        state.activeId = targetId;
        state.shiftStartedAt = t;
        state.shiftEndsAt = t + shiftMs;
        state.prep = null;
        state.overlapWaiting = false;
        state.draining = null;
        state.lastHandover = { from: oldId || null, to: targetId, at: t, mode, ...handoverExtra };
        log(`AKTIF → ${targetId} (${mode}${oldId ? ` dari ${oldId}` : ''})`);
        // Jika hub masih kosong, jadikan target sumber snapshot awal.
        if (!hasSnapshotFn() && !pulled) {
            try {
                const res = await pullFn(targetId);
                recordPull(targetId, res, t);
            } catch (err) {
                state.sync.lastError = `pull ${targetId}: ${truncate(err?.message || err, 140)}`;
            }
        }
        return true;
    }

    async function ensureActive(t) {
        if (state.activeId) {
            const cur = state.nodes[state.activeId];
            if (cur && cur.health === 'online') return true;
            const oldId = state.activeId;
            const reason = cur?.health === 'cooldown' ? 'cooldown' : 'offline';
            log(`AKTIF ${oldId} tidak tersedia (${reason}); failover otomatis`);
            state.activeId = null;
            state.prep = null;
            state.draining = null;
            const startFrom = oldId || state.lastHandover?.to || null;
            for (const id of orderedAfter(startFrom)) {
                if (!workerReady(state.nodes[id])) continue;
                const ok = await promoteTo(id, 'failover', t, { fromId: oldId, reason });
                if (ok) return true;
            }
            log('tidak ada Instabox online yang siap; menunggu');
            state.overlapWaiting = true;
            return false;
        }
        const candidates = [];
        for (const base of nodes) {
            if (workerReady(state.nodes[base.id])) candidates.push(base.id);
        }
        const startFrom = state.lastHandover?.to || null;
        const ordered = [];
        if (startFrom) {
            for (const id of orderedAfter(startFrom)) if (candidates.includes(id)) ordered.push(id);
        }
        for (const id of candidates) if (!ordered.includes(id)) ordered.push(id);
        for (const id of ordered) {
            const ok = await promoteTo(id, state.lastHandover ? 'failover' : 'initial', t);
            if (ok) return true;
        }
        if (!state.overlapWaiting) log('tidak ada Instabox online yang siap; menunggu');
        state.overlapWaiting = true;
        return false;
    }

    async function handleRotation(t) {
        if (!state.activeId || state.nodes[state.activeId]?.health !== 'online') return;
        if (!state.shiftEndsAt) {
            // State lama tanpa jadwal shift: mulai dihitung dari sekarang.
            state.shiftStartedAt = t;
            state.shiftEndsAt = t + shiftMs;
            return;
        }
        const activeId = state.activeId;
        const prepStart = state.shiftEndsAt - overlapMs;
        let nextCandidate = pickHealthyCandidate([activeId]);
        if (state.prep && state.prep.candidateId && (!state.prep.ready || state.nodes[state.prep.candidateId]?.health !== 'online')) {
            state.prep = null;
        }
        if (nextCandidate && state.prep && state.prep.candidateId !== nextCandidate) state.prep = null;

        // Fase persiapan/overlap: sinkronkan lebih awal ke kandidat sebelum batas shift.
        if (t >= prepStart && t < state.shiftEndsAt && nextCandidate) {
            if (!(state.prep && state.prep.ready && state.prep.candidateId === nextCandidate)) {
                await prepareHandover(nextCandidate, t);
            }
            return;
        }
        if (t < state.shiftEndsAt) return;

        // Batas shift tercapai.
        const oldId = activeId;
        const oldLeases = leases.get(oldId) || 0;
        const delayed = t - state.shiftEndsAt;
        const mode = oldLeases > 0 || delayed > overlapMs ? 'overlap' : 'smooth';
        const excluded = [activeId];
        if (state.prep && state.nodes[state.prep.candidateId]?.health === 'online') {
            const preferred = state.prep.candidateId;
            if (await promoteTo(preferred, mode, t, { fromId: oldId, delayedMs: Math.max(0, delayed) })) {
                finalizeHandoverDraining(oldId, oldLeases, t, mode);
                return;
            }
            excluded.push(preferred);
        }
        for (const id of orderedAfter(activeId)) {
            if (excluded.includes(id)) continue;
            if (!workerReady(state.nodes[id])) continue;
            if (await promoteTo(id, mode, t, { fromId: oldId, delayedMs: Math.max(0, delayed) })) {
                finalizeHandoverDraining(oldId, oldLeases, t, mode);
                return;
            }
            excluded.push(id);
        }
        if (!state.overlapWaiting) {
            log(`shift ${activeId} berakhir; belum ada kandidat siap, tetap AKTIF (mode overlap)`);
            state.overlapWaiting = true;
        }
    }

    function finalizeHandoverDraining(oldId, oldLeases, t, mode) {
        const oldOnline = state.nodes[oldId]?.health === 'online';
        if (oldOnline && oldLeases > 0) {
            state.draining = { id: oldId, since: t, until: t + overlapMs, opsAtSwitch: oldLeases };
            log(`${oldId} overlap/drain ${oldLeases} operasi sampai ${iso(t + overlapMs)}`);
        } else {
            state.draining = null;
        }
    }

    async function periodicSync(t) {
        const activeId = state.activeId;
        if (!activeId || state.nodes[activeId]?.health !== 'online') return;
        if (t - (state.sync.lastPullAt || 0) < syncIntervalMs) return;
        try {
            const res = await pullFn(activeId);
            recordPull(activeId, res, t);
        } catch (err) {
            const cls = classifyRemoteError(err);
            if (cls?.kind === 'cooldown' || cls?.kind === 'offline') {
                setNodeFailure(activeId, { ...cls, message: err?.message }, t);
                return;
            }
            state.sync.lastError = `pull ${activeId}: ${truncate(err?.message || err, 140)}`;
            log('sync berkala pull gagal:', state.sync.lastError);
            return;
        }
        if (!hasSnapshotFn()) return;
        for (const base of nodes) {
            if (base.id === activeId) continue;
            const ns = state.nodes[base.id];
            if (ns.health !== 'online') continue;
            if (state.draining?.id === base.id) continue;
            try {
                const res = await pushFn(base.id);
                ns.lastPushedAt = t;
                ns.syncRevision = res?.revision || state.sync.revision || '';
            } catch (err) {
                const cls = classifyRemoteError(err);
                if (cls?.kind === 'cooldown' || cls?.kind === 'offline') setNodeFailure(base.id, { ...cls, message: err?.message }, t);
                log(`sync berkala push ${base.id} gagal: ${truncate(err?.message || err, 140)}`);
            }
        }
    }

    function cleanupDraining(t) {
        if (!state.draining) return;
        const d = state.draining;
        const ns = state.nodes[d.id];
        const ops = leases.get(d.id) || 0;
        if (!ns || ns.health !== 'online' || ops === 0 || t >= d.until) {
            state.draining = null;
            log(`drain ${d.id} selesai (ops=${ops})`);
        }
    }

    async function tickInternal(force = false) {
        const t = now();
        await probeDue(t, force);
        await ensureActive(t);
        await handleRotation(t);
        await periodicSync(t);
        cleanupDraining(t);
        recomputeStatuses(t);
        state.updatedAt = t;
        state.config = { shiftMs, overlapMs, healthIntervalMs, syncIntervalMs };
        persistState();
    }

    async function tick(force = false) {
        if (tickRunning) return tickRunning;
        tickRunning = exclusive(() => tickInternal(force)).finally(() => { tickRunning = null; });
        return tickRunning;
    }

    function publicNode(id) {
        const base = nodeById.get(id);
        const ns = state.nodes[id];
        return {
            id,
            sshHost: base?.sshHost || ns?.sshHost,
            label: base?.label || ns?.label || id,
            hostname: ns?.hostname || '',
        };
    }

    function makeLease(id) {
        const node = publicNode(id);
        leases.set(id, (leases.get(id) || 0) + 1);
        let released = false;
        return {
            node,
            nodeId: id,
            release() {
                if (released) return;
                released = true;
                const next = Math.max(0, (leases.get(id) || 1) - 1);
                if (next === 0) leases.delete(id); else leases.set(id, next);
                if (next === 0 && state.draining?.id === id) {
                    exclusive(async () => {
                        if ((leases.get(id) || 0) === 0 && state.draining?.id === id) {
                            state.draining = null;
                            recomputeStatuses(now());
                            persistState();
                            log(`drain ${id} selesai (operasi habis)`);
                        }
                    }).catch(() => {});
                }
            },
        };
    }

    async function acquireActive() {
        await tick(false);
        let activeId = state.activeId;
        if (activeId && state.nodes[activeId]?.health === 'online' && workerReady(state.nodes[activeId])) {
            return makeLease(activeId);
        }
        await tick(true);
        activeId = state.activeId;
        if (activeId && state.nodes[activeId]?.health === 'online' && workerReady(state.nodes[activeId])) {
            return makeLease(activeId);
        }
        return null;
    }

    async function reportNodeFailure(nodeId, info) {
        if (!nodeById.has(nodeId)) return;
        return exclusive(async () => {
            const t = now();
            setNodeFailure(nodeId, info || { kind: 'offline' }, t);
            recomputeStatuses(t);
            const wasActive = state.activeId === nodeId;
            if (wasActive) {
                state.activeId = null;
                state.prep = null;
                state.draining = null;
            }
            // Segera pilih pengganti; jangan probe semua node dulu agar failover cepat.
            await ensureActive(t);
            cleanupDraining(t);
            recomputeStatuses(t);
            state.updatedAt = t;
            persistState();
        });
    }

    async function syncNow() {
        return exclusive(async () => {
            const t = now();
            const activeId = state.activeId;
            if (!activeId || state.nodes[activeId]?.health !== 'online') return { ok: false, error: 'tidak ada node AKTIF' };
            try {
                const p = await pullFn(activeId);
                recordPull(activeId, p, t);
                const pushed = [];
                for (const base of nodes) {
                    if (base.id === activeId) continue;
                    const ns = state.nodes[base.id];
                    if (ns.health !== 'online') continue;
                    try {
                        const pr = await pushFn(base.id);
                        ns.lastPushedAt = t;
                        ns.syncRevision = pr?.revision || state.sync.revision || '';
                        pushed.push(base.id);
                    } catch (err) {
                        pushed.push(`${base.id}:gagal`);
                    }
                }
                state.updatedAt = t;
                persistState();
                return { ok: true, revision: state.sync.revision, pushed };
            } catch (err) {
                state.sync.lastError = truncate(err?.message || err, 160);
                persistState();
                return { ok: false, error: state.sync.lastError };
            }
        });
    }

    async function start({ schedule = true } = {}) {
        if (started) return;
        started = true;
        stopped = false;
        await exclusive(() => tickInternal(true));
        if (schedule) {
            timer = setInterval(() => {
                if (!stopped) tick(false).catch((err) => log('tick error:', truncate(err?.message || err, 140)));
            }, tickIntervalMs);
            timer.unref?.();
        }
    }

    function stop() {
        stopped = true;
        if (timer) { clearInterval(timer); timer = null; }
        started = false;
    }

    function getState() {
        recomputeStatuses(now());
        return JSON.parse(JSON.stringify(state));
    }

    return {
        start,
        stop,
        tick,
        acquireActive,
        reportNodeFailure,
        syncNow,
        getState,
        nodeIds: () => nodes.map((n) => n.id),
        getLeaseCount: (id) => leases.get(id) || 0,
        getNodeConfig: (id) => publicNode(id),
        _internal: { state: () => state, probeDue, handleRotation, ensureActive, prepareHandover, periodicSync, cleanupDraining, recomputeStatuses, now, promoteTo, finalizeHandoverDraining },
    };
}

export default { createInstaPool, createHubSync, DEFAULT_NODES, STATUS, parseCooldownMessage, classifySshFailure, classifyRemoteError };
