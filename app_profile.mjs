// ===== app_profile.mjs — Profil aplikasi universal untuk sistem rotasi_vps =====
// Satu sumber kebenaran untuk asumsi per-proyek: nama layanan systemd, perintah
// aplikasi, berkas/direktori state yang di-snapshot, dependensi/tool yang dicek,
// dan apakah aplikasi membutuhkan PostgreSQL atau sesi WhatsApp.
//
// Profil bawaan:
//   - whatsapp-bot (default, kompatibel penuh dengan deployment lama)
//   - generic      (untuk bot Telegram/Discord, scraper, webhook/API, worker AI, dll.)
//
// Konfigurasi proyek dapat berupa JSON (app_config.json) yang menimpa sebagian
// field profil bawaan. File ini TIDAK boleh memuat secret/token/password.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PROFILE_ID = 'whatsapp-bot';
export const PROFILE_FILE_NAME = 'app_config.json';

// Berkas harness minimal yang selalu dibutuhkan node untuk menjalankan runner,
// lease guard, snapshot, dan transfer snapshot.
export const HARNESS_FILES = [
    'app_profile.mjs',
    'app_runner.mjs',
    'lease_guard.mjs',
    'state_snapshot.mjs',
    'snapshot_transfer.mjs',
];

// Driver PostgreSQL hanya dibutuhkan bila profil memakai PostgreSQL.
export const PG_HARNESS_FILES = [
    'pg_db.js',
    'pg_tunnel.js',
    'src/pg/build.js',
    'src/pg/cf.js',
    'src/pg/connection.js',
    'src/pg/diagnostics.js',
    'src/pg/errors.js',
    'src/pg/index.js',
    'src/pg/large.js',
    'src/pg/pool.js',
    'src/pg/protocol.js',
    'src/pg/query.js',
    'src/pg/result.js',
    'src/pg/socket.js',
    'src/pg/startup.js',
    'src/pg/subscribe.js',
    'src/pg/types.js',
];

export const WHATSAPP_RUNTIME_FILES = [
    'app_profile.mjs',
    'app_runner.mjs',
    'state_snapshot.mjs',
    'snapshot_transfer.mjs',
    'lease_guard.js',
    'lease_guard.mjs',
    'index.js',
    'sv_tools.js',
    'gemini_pool.js',
    'memory_store.js',
    'face_memory.js',
    'vps_status.js',
    'insta_pool.js',
    'pg_db.js',
    'pg_tunnel.js',
    'sv_users.js',
    'src/rich.js',
    'src/pg/build.js',
    'src/pg/cf.js',
    'src/pg/connection.js',
    'src/pg/diagnostics.js',
    'src/pg/errors.js',
    'src/pg/index.js',
    'src/pg/large.js',
    'src/pg/pool.js',
    'src/pg/protocol.js',
    'src/pg/query.js',
    'src/pg/result.js',
    'src/pg/socket.js',
    'src/pg/startup.js',
    'src/pg/subscribe.js',
    'src/pg/types.js',
    'package.json',
    'package-lock.json',
    'opencode-web.service',
];

const WA_TOOL_CHECKS = {
    ffmpeg: { type: 'command', command: 'ffmpeg', args: ['-version'] },
    ffprobe: { type: 'command', command: 'ffprobe', args: ['-version'] },
    ytdlp: { type: 'command', path: '/data/home/venv/bin/yt-dlp', args: ['--version'] },
    venvPython: { type: 'exists', path: '/data/home/venv/bin/python' },
    sodl: { type: 'exists', path: '/data/workspace/videoworker/sodl.py' },
    autoclip: { type: 'exists', path: '/data/workspace/videoworker/autoclip.py' },
    stylemimic: { type: 'exists', path: '/data/workspace/videoworker/stylemimic.py' },
};

const BUILTIN_PROFILES = {
    'whatsapp-bot': {
        version: 1,
        profile: 'whatsapp-bot',
        name: 'Bot WhatsApp (Baileys) + OpenCode',
        primaryService: 'bot-wa',
        requireConnected: true,
        postgres: {
            required: true,
            tables: [
                'users', 'groups', 'group_tools', 'owner_groups', 'memories',
                'owner_notes', 'face_memories', 'key_value', 'pending_downloads',
                'pending_story', 'pending_ai_tools',
            ],
        },
        state: {
            files: ['.env', 'users.json', 'groups.json', 'sv_speed_cache.json'],
            requiredFiles: ['.env'],
            authDir: 'auth_info_baileys',
            requireAuthCreds: true,
            extraDirs: {
                insta_state: '/data/home/insta_state',
                workspace: '/data/workspace',
            },
            dashboardUsers: true,
            allowNoVault: false,
            allowEmpty: false,
            prePackCommand: '',
            postExtractCommand: '',
        },
        runtime: {
            mode: 'list',
            files: WHATSAPP_RUNTIME_FILES,
            requiredFiles: ['state_snapshot.mjs', 'index.js'],
            entry: 'index.js',
            docFiles: ['aturan.md', 'ingatan.md', 'roadmap.md', 'log.md'],
            sourceDir: '',
        },
        checks: {
            deps: ['better-sqlite3', '@whiskeysockets/baileys', 'sharp', 'dotenv'],
            toolChecks: WA_TOOL_CHECKS,
            requiredTools: Object.keys(WA_TOOL_CHECKS),
        },
        run: {
            command: '',
            cwd: '.',
            env: {},
            healthUrl: '',
            healthIntervalMs: 15000,
            gracefulStopMs: 10000,
            loadDotEnv: true,
        },
        node: {
            dir: '/data/home/bot_wa',
            tmpDir: '/data/tmp',
        },
        sidecar: {
            opencode: true,
        },
    },
    generic: {
        version: 1,
        profile: 'generic',
        name: 'Aplikasi Universal',
        primaryService: 'sv-app',
        requireConnected: false,
        postgres: {
            required: false,
            tables: [],
        },
        state: {
            files: ['.env'],
            requiredFiles: [],
            authDir: null,
            requireAuthCreds: false,
            extraDirs: {},
            dashboardUsers: false,
            allowNoVault: true,
            allowEmpty: true,
            prePackCommand: '',
            postExtractCommand: '',
        },
        runtime: {
            mode: 'auto',
            files: [],
            requiredFiles: HARNESS_FILES.slice(),
            entry: 'app_runner.mjs',
            docFiles: [],
            sourceDir: 'app',
        },
        checks: {
            deps: [],
            toolChecks: {},
            requiredTools: [],
        },
        run: {
            command: '',
            cwd: '.',
            env: {},
            healthUrl: '',
            healthIntervalMs: 15000,
            gracefulStopMs: 10000,
            loadDotEnv: true,
        },
        node: {
            dir: '/data/home/app',
            tmpDir: '/data/tmp',
        },
        sidecar: {
            opencode: false,
        },
    },
};

function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clone(value) {
    if (Array.isArray(value)) return value.map(clone);
    if (isPlainObject(value)) {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = clone(v);
        return out;
    }
    return value;
}

function deepMerge(base, extra) {
    if (extra === null) return null;
    if (Array.isArray(extra)) return clone(extra);
    if (isPlainObject(extra)) {
        const out = isPlainObject(base) ? { ...base } : {};
        for (const [k, v] of Object.entries(extra)) {
            out[k] = deepMerge(out[k], v);
        }
        return out;
    }
    return extra;
}

function str(value, fallback = '', max = 4000) {
    if (value === undefined || value === null) return fallback;
    const s = String(value).trim();
    if (s.length > max) throw new Error(`nilai terlalu panjang (maks ${max} karakter)`);
    if (s.includes('\0')) throw new Error('nilai memuat karakter NUL');
    return s;
}

function bool(value, fallback = false) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === '1' || value === 'true') return true;
    if (value === 0 || value === '0' || value === 'false') return false;
    throw new Error(`nilai boolean tidak valid: ${value}`);
}

function int(value, fallback, min, max) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error(`nilai angka tidak valid: ${value}`);
    return Math.max(min, Math.min(max, Math.round(n)));
}

function ensureNoNewline(value, label) {
    const s = String(value || '');
    if (/[\r\n\0]/.test(s)) throw new Error(`${label} tidak boleh multi-baris/NUL`);
    return s;
}

export function normalizeServiceName(value, fallback = 'sv-app') {
    let s = str(value, fallback, 100).replace(/\.service$/i, '');
    if (!s) s = fallback;
    if (!/^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$/.test(s)) throw new Error(`nama service systemd tidak valid: ${value}`);
    return s;
}

export function normalizeRelPath(value, label = 'path') {
    let s = ensureNoNewline(String(value ?? '').trim(), label).replace(/\\/g, '/');
    s = s.replace(/^\.\//, '').replace(/\/+$/, '');
    while (s.includes('//')) s = s.replace(/\/\//g, '/');
    if (!s || s === '.') throw new Error(`${label} tidak boleh kosong`);
    if (s.startsWith('/')) throw new Error(`${label} harus path relatif: ${value}`);
    const parts = s.split('/');
    for (const part of parts) {
        if (!part || part === '.' || part === '..') throw new Error(`${label} tidak aman: ${value}`);
    }
    return parts.join('/');
}

function normalizeAbsPath(value, label) {
    let s = ensureNoNewline(String(value ?? '').trim(), label);
    if (!s.startsWith('/')) throw new Error(`${label} harus path absolut: ${value}`);
    const norm = path.posix.normalize(s).replace(/\/+$/, '');
    if (!norm || norm === '/' || norm.includes('/../') || norm.endsWith('/..')) throw new Error(`${label} tidak aman: ${value}`);
    return norm;
}

function normalizeDirTarget(value, label) {
    const s = ensureNoNewline(String(value ?? '').trim(), label);
    if (!s) throw new Error(`${label} tidak boleh kosong`);
    if (s.startsWith('/')) return normalizeAbsPath(s, label);
    return normalizeRelPath(s, label);
}

function normalizeRelList(value, label, { allowEmpty = true } = {}) {
    if (value === undefined || value === null) value = [];
    if (!Array.isArray(value)) throw new Error(`${label} harus array`);
    const out = [];
    for (const item of value) {
        const rel = normalizeRelPath(item, label);
        if (!out.includes(rel)) out.push(rel);
    }
    if (!allowEmpty && !out.length) throw new Error(`${label} tidak boleh kosong`);
    return out;
}

function normalizePackageList(value, label) {
    if (value === undefined || value === null) value = [];
    if (!Array.isArray(value)) throw new Error(`${label} harus array`);
    const out = [];
    for (const item of value) {
        const pkg = str(item, '', 160);
        if (!/^[A-Za-z0-9@][A-Za-z0-9._/@-]*$/.test(pkg)) throw new Error(`nama paket tidak valid di ${label}: ${pkg}`);
        if (!out.includes(pkg)) out.push(pkg);
    }
    return out;
}

function normalizeToolCheck(name, raw) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error(`nama toolChecks tidak valid: ${name}`);
    let rawObj;
    if (typeof raw === 'string') {
        const s = ensureNoNewline(raw.trim(), `toolChecks.${name}`);
        rawObj = s.startsWith('/') || s.startsWith('./') ? { type: 'exists', path: s } : { type: 'command', command: s };
    } else if (isPlainObject(raw)) {
        rawObj = raw;
    } else {
        throw new Error(`toolChecks.${name} harus objek/string`);
    }
    const explicitType = str(rawObj.type, '', 20);
    const target = rawObj.command ?? rawObj.path ?? '';
    let type = explicitType;
    if (!type) type = (rawObj.path && !rawObj.command) ? 'exists' : 'command';
    if (type !== 'exists' && type !== 'command') throw new Error(`toolChecks.${name}.type tidak dikenal: ${type}`);
    const args = Array.isArray(rawObj.args) ? rawObj.args.map((a) => ensureNoNewline(String(a), `toolChecks.${name}.args`)) : [];
    if (type === 'exists') {
        const p = path.isAbsolute(String(target)) ? normalizeAbsPath(target, `toolChecks.${name}.path`) : normalizeDirTarget(target, `toolChecks.${name}.path`);
        return { type, path: p };
    }
    const targetStr = ensureNoNewline(String(target || '').trim(), `toolChecks.${name}`);
    if (!targetStr) throw new Error(`toolChecks.${name} butuh command/path`);
    if (targetStr.startsWith('/')) return { type: 'command', path: normalizeAbsPath(targetStr, `toolChecks.${name}.path`), args };
    return { type: 'command', command: str(targetStr, '', 200), args };
}

function normalizeEnvMap(value, label) {
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) throw new Error(`${label} harus objek`);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`nama env tidak valid di ${label}: ${k}`);
        out[k] = str(v, '', 8192);
    }
    return out;
}

function normalizeCommand(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return ensureNoNewline(value.trim(), 'run.command').slice(0, 4000);
    if (Array.isArray(value)) {
        const arr = value.map((v) => ensureNoNewline(String(v), 'run.command')).filter((v) => v.length > 0);
        return arr.length ? arr : '';
    }
    throw new Error('run.command harus string atau array string');
}

function normalizeConfig(raw, profileId) {
    const src = isPlainObject(raw) ? raw : {};
    const pgSrc = isPlainObject(src.postgres) ? src.postgres : {};
    const stateSrc = isPlainObject(src.state) ? src.state : {};
    const runtimeSrc = isPlainObject(src.runtime) ? src.runtime : {};
    const checksSrc = isPlainObject(src.checks) ? src.checks : {};
    const runSrc = isPlainObject(src.run) ? src.run : {};
    const nodeSrc = isPlainObject(src.node) ? src.node : {};
    const sidecarSrc = isPlainObject(src.sidecar) ? src.sidecar : {};

    const files = normalizeRelList(stateSrc.files, 'state.files');
    const requiredFiles = normalizeRelList(stateSrc.requiredFiles, 'state.requiredFiles');
    for (const rel of requiredFiles) {
        if (!files.includes(rel)) files.push(rel);
    }

    let authDir = stateSrc.authDir === null || stateSrc.authDir === undefined
        ? null
        : str(stateSrc.authDir, '', 200);
    if (authDir === '') authDir = null;
    if (authDir !== null) {
        if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(authDir) || authDir === '.' || authDir === '..') {
            throw new Error(`state.authDir harus nama direktori relatif sederhana: ${authDir}`);
        }
    }

    const extraDirs = {};
    if (stateSrc.extraDirs !== undefined && stateSrc.extraDirs !== null) {
        if (!isPlainObject(stateSrc.extraDirs)) throw new Error('state.extraDirs harus objek { nama: path }');
        for (const [top, target] of Object.entries(stateSrc.extraDirs)) {
            if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(top) || top === '.' || top === '..' || top === '.sv_empty' || top === 'bot.db') {
                throw new Error(`kunci state.extraDirs tidak valid: ${top}`);
            }
            extraDirs[top] = normalizeDirTarget(target, `state.extraDirs.${top}`);
        }
    }

    // Cegah tabrakan path arsip antara state.files dan extraDirs/authDir.
    for (const rel of files) {
        const top = rel.split('/')[0];
        if (authDir && (rel === authDir || top === authDir)) {
            throw new Error(`state.files ${rel} bertabrakan dengan state.authDir ${authDir}`);
        }
        if (Object.hasOwn(extraDirs, top)) {
            throw new Error(`state.files ${rel} bertabrakan dengan state.extraDirs ${top}`);
        }
    }
    for (const top of Object.keys(extraDirs)) {
        if (authDir && top === authDir) throw new Error(`state.extraDirs ${top} bertabrakan dengan state.authDir`);
    }

    const tables = [];
    if (pgSrc.tables !== undefined && pgSrc.tables !== null) {
        if (!Array.isArray(pgSrc.tables)) throw new Error('postgres.tables harus array');
        for (const t of pgSrc.tables) {
            const name = str(t, '', 80);
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`nama tabel postgres tidak valid: ${t}`);
            if (!tables.includes(name)) tables.push(name);
        }
    }

    const deps = normalizePackageList(checksSrc.deps, 'checks.deps');
    const toolChecks = {};
    if (checksSrc.toolChecks !== undefined && checksSrc.toolChecks !== null) {
        if (!isPlainObject(checksSrc.toolChecks)) throw new Error('checks.toolChecks harus objek');
        for (const [name, def] of Object.entries(checksSrc.toolChecks)) {
            toolChecks[name] = normalizeToolCheck(name, def);
        }
    }
    let requiredTools = Array.isArray(checksSrc.requiredTools)
        ? checksSrc.requiredTools.map((t) => str(t, '', 80))
        : Object.keys(toolChecks);
    for (const t of requiredTools) {
        if (!toolChecks[t]) throw new Error(`checks.requiredTools memuat tool tak terdefinisi: ${t}`);
    }
    requiredTools = [...new Set(requiredTools)];

    const filesRuntime = normalizeRelList(runtimeSrc.files, 'runtime.files');
    const requiredRuntime = normalizeRelList(runtimeSrc.requiredFiles, 'runtime.requiredFiles');
    const docFiles = normalizeRelList(runtimeSrc.docFiles, 'runtime.docFiles');
    let mode = str(runtimeSrc.mode, 'list', 20).toLowerCase();
    if (mode !== 'list' && mode !== 'auto') throw new Error(`runtime.mode tidak dikenal: ${mode}`);
    let entry = str(runtimeSrc.entry, '', 300);
    if (entry) entry = normalizeRelPath(entry, 'runtime.entry');
    let sourceDir = ensureNoNewline(str(runtimeSrc.sourceDir, '', 400), 'runtime.sourceDir');
    if (sourceDir === '.') throw new Error('runtime.sourceDir tidak boleh "."');
    if (sourceDir.startsWith('/')) sourceDir = normalizeAbsPath(sourceDir, 'runtime.sourceDir');
    else if (sourceDir) sourceDir = normalizeRelPath(sourceDir, 'runtime.sourceDir');

    const healthUrl = str(runSrc.healthUrl, '', 1000);
    if (healthUrl && !/^https?:\/\//i.test(healthUrl)) throw new Error('run.healthUrl harus URL http/https');
    let cwd = ensureNoNewline(str(runSrc.cwd, '.', 500), 'run.cwd') || '.';
    if (cwd !== '.' && !cwd.startsWith('/')) cwd = normalizeRelPath(cwd, 'run.cwd');
    else if (cwd.startsWith('/')) cwd = normalizeAbsPath(cwd, 'run.cwd');

    const out = {
        version: 1,
        profile: profileId,
        name: str(src.name, '', 160) || 'Aplikasi',
        primaryService: normalizeServiceName(src.primaryService, 'sv-app'),
        requireConnected: bool(src.requireConnected, false),
        postgres: {
            required: bool(pgSrc.required, false),
            tables,
        },
        state: {
            files,
            requiredFiles,
            authDir,
            requireAuthCreds: bool(stateSrc.requireAuthCreds, false),
            extraDirs,
            dashboardUsers: bool(stateSrc.dashboardUsers, false),
            allowNoVault: bool(stateSrc.allowNoVault, true),
            allowEmpty: bool(stateSrc.allowEmpty, true),
            prePackCommand: ensureNoNewline(str(stateSrc.prePackCommand, '', 4000), 'state.prePackCommand'),
            postExtractCommand: ensureNoNewline(str(stateSrc.postExtractCommand, '', 4000), 'state.postExtractCommand'),
        },
        runtime: {
            mode,
            files: filesRuntime,
            requiredFiles: requiredRuntime,
            entry,
            docFiles,
            sourceDir,
        },
        checks: {
            deps,
            toolChecks,
            requiredTools,
        },
        run: {
            command: normalizeCommand(runSrc.command),
            cwd,
            env: normalizeEnvMap(runSrc.env, 'run.env'),
            healthUrl,
            healthIntervalMs: int(runSrc.healthIntervalMs, 15000, 1000, 3600000),
            gracefulStopMs: int(runSrc.gracefulStopMs, 10000, 1000, 60000),
            loadDotEnv: bool(runSrc.loadDotEnv, true),
        },
        node: {
            dir: normalizeAbsPath(nodeSrc.dir, 'node.dir'),
            tmpDir: normalizeAbsPath(nodeSrc.tmpDir, 'node.tmpDir'),
        },
        sidecar: {
            opencode: bool(sidecarSrc.opencode, false),
        },
    };
    return out;
}

function readConfigFile(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
        throw new Error(`gagal membaca konfigurasi ${file}: ${err?.message || err}`);
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch (err) {
        throw new Error(`konfigurasi ${file} bukan JSON valid: ${err?.message || err}`);
    }
    if (!isPlainObject(parsed)) throw new Error(`konfigurasi ${file} harus objek JSON`);
    return parsed;
}

export function resolveConfigPath({ dir = '', dataDir = '', configPath = '' } = {}) {
    if (configPath) {
        const file = path.resolve(configPath);
        if (!fs.existsSync(file)) throw new Error(`file konfigurasi tidak ditemukan: ${file}`);
        return file;
    }
    if (process.env.SV_APP_CONFIG) {
        const file = path.resolve(process.env.SV_APP_CONFIG);
        if (!fs.existsSync(file)) throw new Error(`file SV_APP_CONFIG tidak ditemukan: ${file}`);
        return file;
    }
    const candidates = [];
    if (dataDir) candidates.push(path.join(path.resolve(dataDir), PROFILE_FILE_NAME));
    if (dir) candidates.push(path.join(path.resolve(dir), PROFILE_FILE_NAME));
    for (const file of candidates) {
        if (fs.existsSync(file)) return file;
    }
    return '';
}

const BUILTIN_PROFILE_IDS = Object.freeze(Object.keys(BUILTIN_PROFILES));

export function loadAppProfile(options = {}) {
    const configFile = resolveConfigPath(options);
    const raw = configFile ? readConfigFile(configFile) : {};
    const explicitId = str(options.profileId || options.profile || process.env.SV_APP_PROFILE || '', '', 80);
    const rawId = str(raw.profile || '', '', 80);
    const selectedId = explicitId || rawId || DEFAULT_PROFILE_ID;
    if (!BUILTIN_PROFILES[selectedId]) {
        throw new Error(`profil tidak dikenal: ${selectedId} (didukung: ${BUILTIN_PROFILE_IDS.join(', ')})`);
    }
    const base = clone(BUILTIN_PROFILES[selectedId]);
    const merged = deepMerge(base, raw);
    // Field profile di file tidak boleh mengubah profil yang dipilih lewat argumen/env.
    merged.profile = selectedId;
    return normalizeConfig(merged, selectedId);
}

export function serializeAppProfile(app) {
    return {
        version: 1,
        profile: app.profile,
        name: app.name,
        primaryService: app.primaryService,
        requireConnected: app.requireConnected,
        postgres: clone(app.postgres),
        state: clone(app.state),
        runtime: clone(app.runtime),
        checks: clone(app.checks),
        run: clone(app.run),
        node: clone(app.node),
        sidecar: clone(app.sidecar),
    };
}

export function usesPostgres(app) {
    return !!(app?.postgres?.required
        || (Array.isArray(app?.postgres?.tables) && app.postgres.tables.length > 0)
        || app?.state?.dashboardUsers);
}

export function harnessFilesFor(app) {
    if (app?.profile === 'whatsapp-bot' && app?.runtime?.mode === 'list' && Array.isArray(app?.runtime?.files) && app.runtime.files.length) {
        return app.runtime.files.slice();
    }
    const out = HARNESS_FILES.slice();
    if (usesPostgres(app)) {
        for (const rel of PG_HARNESS_FILES) if (!out.includes(rel)) out.push(rel);
    }
    return out;
}

export function bootstrapFilesFor(app) {
    if (app?.profile === 'whatsapp-bot' && app?.runtime?.mode === 'list' && Array.isArray(app?.runtime?.files) && app.runtime.files.length) {
        return app.runtime.files.slice();
    }
    // Profil universal: harness minimal selalu dipasang installer; kode proyek
    // disinkronkan supervisor dari runtime.sourceDir di vps-bot.
    const out = harnessFilesFor(app);
    for (const rel of (app?.runtime?.files || [])) if (!out.includes(rel)) out.push(rel);
    return out;
}

const AUTO_EXCLUDE_DIRS = new Set([
    'node_modules', '.git', '__pycache__', '.venv', 'venv', '.cache', 'tmp', '.ssh',
    'sv_runtime', 'staging', 'ssh_bundle', 'auth_info_baileys', '.sv', '.pytest_cache',
    '.mypy_cache', '.tox',
]);
const AUTO_EXCLUDE_FILE_RE = /\.(?:log|mp4|mkv|webm|mov|avi|mp3|wav|ogg|zip|tar|gz|tgz|7z|rar|pyc|pyo|db|sqlite|sqlite3|db-wal|db-shm|db-journal|pem|key|p12|pfx)$/i;
const AUTO_EXCLUDE_NAMES = new Set([
    '.env', 'node_config.json', 'app_config.json', 'agent_config.json', 'node_tokens.json',
    'last_pack.json', 'bot_heartbeat.json', 'bot_lease.json', 'cold_supervisor_state.json',
    'insta_pool_state.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa.pub',
    'id_ed25519.pub', 'authorized_keys', 'known_hosts', 'vault.key', 'snapshot_key',
]);
const AUTO_MAX_FILES = 1500;
const AUTO_MAX_FILE_BYTES = 16 * 1024 * 1024;
const AUTO_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

function discoverProjectFiles(rootDir, app, reservedRelSet) {
    const out = [];
    const warnings = [];
    let total = 0;
    const reservedTops = new Set(Object.keys(app.state.extraDirs || {}));
    if (app.state.authDir) reservedTops.add(app.state.authDir);
    const stateFileSet = new Set([...app.state.files, ...app.state.requiredFiles]);
    function walk(relDir) {
        let entries;
        try { entries = fs.readdirSync(path.join(rootDir, relDir), { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
            if (out.length >= AUTO_MAX_FILES) {
                if (!warnings.some((w) => w.includes('batas jumlah berkas'))) warnings.push(`auto-sync: batas jumlah berkas (${AUTO_MAX_FILES}) tercapai; sisanya dilewati`);
                return;
            }
            const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
            if (ent.isSymbolicLink()) continue;
            if (ent.isDirectory()) {
                if (AUTO_EXCLUDE_DIRS.has(ent.name)) continue;
                if (!relDir && reservedTops.has(ent.name)) continue;
                walk(rel);
                continue;
            }
            if (!ent.isFile()) continue;
            if (AUTO_EXCLUDE_NAMES.has(ent.name)) continue;
            if (/^\.env\./i.test(ent.name) && ent.name !== '.env.example' && ent.name !== '.env.sample') continue;
            if (AUTO_EXCLUDE_FILE_RE.test(ent.name)) continue;
            if (reservedRelSet.has(rel)) continue;
            if (stateFileSet.has(rel)) continue;
            let st;
            try { st = fs.lstatSync(path.join(rootDir, rel)); } catch { continue; }
            if (st.size > AUTO_MAX_FILE_BYTES) {
                warnings.push(`auto-sync: ${rel} dilewati (${st.size} byte > batas ${AUTO_MAX_FILE_BYTES})`);
                continue;
            }
            if (total + st.size > AUTO_MAX_TOTAL_BYTES) {
                warnings.push(`auto-sync: ${rel} dilewati (total melebihi ${AUTO_MAX_TOTAL_BYTES} byte)`);
                continue;
            }
            total += st.size;
            out.push(rel);
        }
    }
    walk('');
    return { files: out, warnings };
}

function pickFallbackPath(rel, candidates) {
    for (const dir of candidates) {
        if (!dir) continue;
        const p = path.join(dir, rel);
        if (fs.existsSync(p)) return p;
    }
    const last = candidates.filter(Boolean).slice(-1)[0] || MODULE_DIR;
    return path.join(last, rel);
}

export function buildRuntimeManifest(app, {
    moduleDir = MODULE_DIR,
    runtimeSourceDir = '',
} = {}) {
    const mDir = path.resolve(moduleDir || MODULE_DIR);
    const warnings = [];
    const files = [];
    const entries = [];
    const byRel = new Map();
    const addEntry = (rel, fallbackPath) => {
        if (byRel.has(rel)) return;
        const clean = normalizeRelPath(rel, 'runtime.files');
        if (files.includes(clean)) return;
        files.push(clean);
        const entry = { rel: clean, fallbackPath };
        entries.push(entry);
        byRel.set(clean, entry);
    };

    let sourceDir = '';
    const rawSource = runtimeSourceDir || app.runtime.sourceDir || '';
    if (rawSource) {
        sourceDir = path.isAbsolute(rawSource) ? path.resolve(rawSource) : path.resolve(mDir, rawSource);
    }
    const sourceExists = !!sourceDir && fs.existsSync(sourceDir) && fs.statSync(sourceDir).isDirectory();

    if (app.profile === 'whatsapp-bot' && app.runtime.mode === 'list') {
        const candidates = [runtimeSourceDir ? (path.isAbsolute(runtimeSourceDir) ? runtimeSourceDir : path.resolve(mDir, runtimeSourceDir)) : '', app.runtime.sourceDir ? sourceDir : '', mDir].filter(Boolean);
        for (const rel of app.runtime.files) {
            addEntry(rel, pickFallbackPath(rel, candidates));
        }
        return { files, entries, sourceDir, warnings };
    }

    const harness = harnessFilesFor(app);
    for (const rel of harness) addEntry(rel, path.join(mDir, rel));
    const reservedHarness = new Set(harness);

    let projectFiles = [];
    if (app.runtime.mode === 'auto') {
        if (!sourceExists) {
            warnings.push(`auto-sync: runtime.sourceDir tidak ditemukan (${sourceDir || '(kosong)'}); hanya harness yang disinkronkan`);
        } else {
            const disc = discoverProjectFiles(sourceDir, app, reservedHarness);
            projectFiles = disc.files;
            warnings.push(...disc.warnings);
        }
    }
    const explicit = app.runtime.files || [];
    const allProject = [...new Set([...projectFiles, ...explicit])];
    const candidates = [sourceDir, mDir].filter(Boolean);
    for (const rel of allProject) {
        if (reservedHarness.has(rel)) {
            if (!projectFiles.includes(rel)) addEntry(rel, path.join(mDir, rel));
            continue;
        }
        addEntry(rel, pickFallbackPath(rel, candidates));
    }
    return { files, entries, sourceDir, warnings };
}

export function resolveNodeDir(app, { remoteDir = '', env = process.env } = {}) {
    const raw = remoteDir || env.SV_NODE_DIR || app?.node?.dir || '/data/home/bot_wa';
    return path.posix.resolve(String(raw));
}

export function resolveNodeTmpDir(app, { env = process.env } = {}) {
    const raw = env.SV_NODE_TMPDIR || app?.node?.tmpDir || '/data/tmp';
    return path.posix.resolve(String(raw));
}

export function parseDotEnvText(text) {
    const out = {};
    for (const line of String(text || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m) continue;
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        } else {
            const hash = val.search(/\s+#/);
            if (hash >= 0) val = val.slice(0, hash).trim();
        }
        out[m[1]] = val;
    }
    return out;
}
