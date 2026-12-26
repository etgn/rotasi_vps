#!/usr/bin/env node
// ===== state_snapshot.mjs — Snapshot konsisten state aplikasi untuk handover/vault =====
// Dijalankan di Instabox node (atau vps-bot saat seeding vault). Perilaku mengikuti
// profil aplikasi di app_profile.mjs (app_config.json / SV_APP_CONFIG / SV_APP_PROFILE):
// - pack: validasi file state wajib + auth (bila profil memerlukan), bungkus state
//   files + authDir + extraDirs ke tar.gz (plus hook prePackCommand opsional).
// - extract: verifikasi allow-list arsip sesuai profil, swap state secara atomik.
// - info: cek kesiapan runtime tanpa membocorkan isi .env/auth/secret.
// - fingerprint: hash metadata state untuk deteksi perubahan.
//
// Profil bawaan `whatsapp-bot` tetap kompatibel dengan deployment lama:
// auth_info_baileys/creds.json, .env, users.json, groups.json, sv_speed_cache.json,
// insta_state, workspace, dan tabel PostgreSQL bot WhatsApp.

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { loadAppProfile, usesPostgres, parseDotEnvText } from './app_profile.mjs';

const require = createRequire(import.meta.url);

const SYNC_EXCLUDE_NAMES = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.cache', 'tmp', '.ssh']);
const SYNC_EXCLUDE_KEY_RE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys)$/i;
const SYNC_EXCLUDE_FILE_RE = /\.(?:log|mp4|mkv|webm|mov|avi|mp3|wav|ogg|zip|tar|gz|tgz|7z|rar)$/i;
const DEP_ALIASES = {
    'better-sqlite3': 'betterSqlite3',
    '@whiskeysockets/baileys': 'baileys',
    sharp: 'sharp',
    dotenv: 'dotenv',
};
const LEGACY_TOOLS = ['ffmpeg', 'ffprobe', 'ytdlp', 'venvPython', 'sodl', 'autoclip', 'stylemimic'];

function profileContext(args = {}) {
    let dir = args.dir ? path.resolve(String(args.dir)) : '';
    if (!dir) {
        const envDir = process.env.BOT_WA_DIR || process.env.SV_APP_DIR || '';
        if (envDir) dir = path.resolve(envDir);
    }
    if (!dir) dir = path.resolve('/data/home/bot_wa');
    const configPath = typeof args.config === 'string' && args.config ? args.config : undefined;
    const profileId = typeof args.profile === 'string' && args.profile ? args.profile : undefined;
    const app = loadAppProfile({ dir, dataDir: dir, configPath, profileId });
    if (!args.dir && !process.env.BOT_WA_DIR && !process.env.SV_APP_DIR) dir = path.resolve(app.node.dir);
    return { dir, app };
}

function camelCaseName(name) {
    return String(name).replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
}

function extraPathsFor(dir, app, args = {}) {
    const out = {};
    for (const [top, target] of Object.entries(app.state.extraDirs || {})) {
        let override = '';
        if (top === 'insta_state') override = args['state-dir'] || args.stateDir || '';
        if (top === 'workspace') override = args['workspace-dir'] || args.workspaceDir || '';
        if (!override) override = args[`${top}-dir`] || args[`${top}Dir`] || args[`${camelCaseName(top)}Dir`] || '';
        if (!override) override = process.env[`${String(top).toUpperCase()}_DIR`] || '';
        const raw = String(override || target || '');
        out[top] = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(dir, raw);
    }
    return out;
}

function copySyncedTree(srcRoot, dstRoot) {
    fs.mkdirSync(dstRoot, { recursive: true, mode: 0o700 });
    for (const f of listSyncedFiles(srcRoot)) {
        const dst = path.join(dstRoot, f.rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(f.abs, dst);
        try { fs.chmodSync(dst, 0o600); } catch {}
    }
}

function listSyncedFiles(rootDir, rel = '', out = []) {
    let entries;
    try { entries = fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true }); } catch { return out; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
        if (SYNC_EXCLUDE_NAMES.has(ent.name)) continue;
        if (ent.isSymbolicLink()) continue;
        const childRel = rel ? `${rel}/${ent.name}` : ent.name;
        const abs = path.join(rootDir, childRel);
        if (ent.isDirectory()) {
            listSyncedFiles(rootDir, childRel, out);
        } else if (ent.isFile()) {
            if (SYNC_EXCLUDE_FILE_RE.test(ent.name)) continue;
            if (SYNC_EXCLUDE_KEY_RE.test(ent.name) || ent.name === 'known_hosts') continue;
            out.push({ abs, rel: childRel });
        }
    }
    return out;
}

function tarExcludeArgs() {
    const args = [];
    for (const name of SYNC_EXCLUDE_NAMES) args.push(`--exclude=${name}`);
    for (const name of ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa.pub', 'id_ed25519.pub', 'authorized_keys', 'known_hosts']) args.push(`--exclude=${name}`);
    for (const ext of ['log', 'mp4', 'mkv', 'webm', 'mov', 'avi', 'mp3', 'wav', 'ogg', 'zip', 'tar', 'gz', 'tgz', '7z', 'rar']) {
        args.push(`--exclude=*.${ext}`);
    }
    return args;
}

async function stageExtraTree(rootDir, dstDir) {
    fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    for (const f of listSyncedFiles(rootDir)) {
        if (/\.(?:db|sqlite)-(?:wal|shm|journal)$/i.test(f.rel)) continue;
        const dst = path.join(dstDir, f.rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
        fs.copyFileSync(f.abs, dst);
        try { fs.chmodSync(dst, 0o600); } catch {}
    }
}

function parseArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const next = argv[i + 1];
            if (next === undefined || next.startsWith('--')) out[key] = true;
            else { out[key] = next; i++; }
        } else {
            out._.push(a);
        }
    }
    return out;
}

function sha256File(file) {
    const h = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.allocUnsafe(1024 * 1024);
        let n;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    } finally {
        fs.closeSync(fd);
    }
    return h.digest('hex');
}

function atomicWriteJson(file, obj) {
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
}

function listAuthFiles(authDir) {
    const out = [];
    function walk(rel) {
        let entries;
        try { entries = fs.readdirSync(path.join(authDir, rel), { withFileTypes: true }); } catch { return; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const ent of entries) {
            const childRel = rel ? `${rel}/${ent.name}` : ent.name;
            if (ent.isDirectory()) walk(childRel);
            else if (ent.isFile() || ent.isSymbolicLink()) out.push(childRel);
        }
    }
    walk('');
    return out;
}

function authDirAbs(dir, app) {
    return app.state.authDir ? path.join(dir, app.state.authDir) : '';
}

function credsPath(dir, app) {
    if (!app.state.authDir) return '';
    return path.join(dir, app.state.authDir, 'creds.json');
}

function validateCredsAt(baseDir, app) {
    const file = credsPath(baseDir, app);
    if (!file) return false;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (parsed && typeof parsed === 'object') return true;
        } catch {}
        const until = Date.now() + 120;
        while (Date.now() < until) { /* spin kecil */ }
    }
    return false;
}

export function computeFingerprint(dir, extraPaths = null, app = null) {
    const profile = app || loadAppProfile({ dir });
    const paths = extraPaths || extraPathsFor(dir, profile, {});
    const h = crypto.createHash('sha256');
    h.update(`profile:${profile.profile}\n`);
    for (const name of profile.state.files) {
        const p = path.join(dir, name);
        try {
            const st = fs.lstatSync(p);
            h.update(`${name}|${st.isSymbolicLink() ? 'l' : (st.isDirectory() ? 'd' : 'f')}|${st.size}|${Math.round(st.mtimeMs * 1000)}|${st.ino}\n`);
        } catch {
            h.update(`${name}|missing\n`);
        }
    }
    if (profile.state.authDir) {
        const authAbs = path.join(dir, profile.state.authDir);
        const files = listAuthFiles(authAbs);
        h.update(`auth:${profile.state.authDir}|count=${files.length}\n`);
        for (const rel of files) {
            try {
                const st = fs.lstatSync(path.join(authAbs, rel));
                h.update(`a:${rel}|${st.size}|${Math.round(st.mtimeMs * 1000)}|${st.ino}\n`);
            } catch {
                h.update(`a:${rel}|gone\n`);
            }
        }
    }
    for (const [top, root] of Object.entries(paths)) {
        if (!fs.existsSync(root)) {
            h.update(`extra:${top}|missing\n`);
            continue;
        }
        const synced = listSyncedFiles(root);
        h.update(`extra:${top}|count=${synced.length}\n`);
        for (const f of synced) {
            try {
                const st = fs.lstatSync(f.abs);
                h.update(`e:${top}/${f.rel}|${st.size}|${Math.round(st.mtimeMs * 1000)}|${st.ino}\n`);
            } catch {
                h.update(`e:${top}/${f.rel}|gone\n`);
            }
        }
    }
    return h.digest('hex');
}

function loadEnvIntoProcess(dir = '') {
    try {
        const text = fs.readFileSync(path.join(dir, '.env'), 'utf8');
        const parsed = parseDotEnvText(text);
        for (const [key, val] of Object.entries(parsed)) process.env[key] = val;
    } catch {}
}

function zeroCounts(tables) {
    const zero = {};
    for (const table of tables) zero[table] = 0;
    return zero;
}

async function probeDb(dir, app) {
    const tables = Array.isArray(app?.postgres?.tables) ? app.postgres.tables : [];
    if (!usesPostgres(app)) return { connected: false, counts: null };
    const zero = zeroCounts(tables);
    const isNode = process.env.BOT_NODE_MODE === '1'
        || (!!dir && fs.existsSync(path.join(dir, 'node_config.json')));
    // Node lama sebelum migrasi bisa belum punya DATABASE_URL di .env. Jangan
    // menunggu timeout tunnel berulang kali; laporkan postgres belum terhubung.
    if (isNode && !String(process.env.DATABASE_URL || '').trim()) {
        return { connected: false, counts: zero };
    }
    let db = null;
    try {
        const mod = await import('./pg_db.js');
        db = mod.createPgDb();
        try {
            await db.prepare('SELECT 1 AS ok').get();
        } catch {
            try { await db.close(); } catch {}
            return { connected: false, counts: zero };
        }
        const counts = { ...zero };
        for (const table of tables) {
            try {
                const row = await db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
                counts[table] = Number(row?.c) || 0;
            } catch {
                counts[table] = 0;
            }
        }
        try { await db.close(); } catch {}
        return { connected: true, counts };
    } catch {
        try { await db?.close(); } catch {}
        return { connected: false, counts: zero };
    }
}

function resolveDisplayNumber(number, dir, app) {
    const clean = String(number || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (!clean) return '';
    if (clean === '32878108913709') return '6283853162123';
    if (!app.state.authDir) return clean;
    try {
        const val = JSON.parse(fs.readFileSync(path.join(dir, app.state.authDir, `lid-mapping-${clean}_reverse.json`), 'utf8'));
        const digits = String(val || '').replace(/[^0-9]/g, '');
        if (digits) return digits === '32878108913709' ? '6283853162123' : digits;
    } catch {}
    return clean;
}

async function readUsersForSnapshot(dir = '', app) {
    const tables = Array.isArray(app?.postgres?.tables) ? app.postgres.tables : [];
    if (!tables.includes('users')) return [];
    const isNode = process.env.BOT_NODE_MODE === '1'
        || (!!dir && fs.existsSync(path.join(dir, 'node_config.json')));
    if (isNode && !String(process.env.DATABASE_URL || '').trim()) return [];
    let rows = [];
    let db = null;
    try {
        const mod = await import('./pg_db.js');
        db = mod.createPgDb();
        try {
            rows = await db.prepare("SELECT number, COALESCE(name,'') AS name, COALESCE(push_name,'') AS pushName FROM users WHERE allowed = 1 ORDER BY number ASC LIMIT 2000").all();
        } catch {
            try {
                rows = await db.prepare("SELECT number, COALESCE(name,'') AS name, '' AS pushName FROM users WHERE allowed = 1 ORDER BY number ASC LIMIT 2000").all();
            } catch { rows = []; }
        }
        await db.close();
    } catch {
        try { await db?.close(); } catch {}
        rows = [];
    }
    return rows.map((r) => {
        const number = String(r.number || '');
        return {
            number,
            displayNumber: dir ? resolveDisplayNumber(number, dir, app) : '',
            name: String(r.name || ''),
            pushName: String(r.pushName || ''),
        };
    });
}

function readCredsNumbers(dir, app) {
    const file = credsPath(dir, app);
    if (!file) return [];
    try {
        const creds = JSON.parse(fs.readFileSync(file, 'utf8'));
        const clean = (v) => String(v || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        return [creds?.me?.id, creds?.me?.lid].map(clean).filter(Boolean);
    } catch {
        return [];
    }
}

async function validateDbState(dir = '', app) {
    let counts = {};
    if (usesPostgres(app)) {
        const probe = await probeDb(dir, app);
        counts = probe.counts || zeroCounts(app.postgres?.tables || []);
    }
    const users = await readUsersForSnapshot(dir, app);
    return { counts, users };
}

function runTar(args, opts = {}) {
    const res = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`tar gagal (exit ${res.status}): ${String(res.stderr || '').slice(0, 240)}`);
    return res;
}

function runHook(command, dir, label, app) {
    if (!command) return;
    const res = spawnSync('/bin/sh', ['-c', String(command)], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, SV_APP_DIR: dir, SV_APP_PROFILE: app.profile },
    });
    if (res.error) throw new Error(`${label} gagal: ${String(res.error.message || res.error).slice(0, 200)}`);
    if (res.status !== 0) throw new Error(`${label} gagal (exit ${res.status}): ${String(res.stderr || '').slice(0, 200)}`);
}

function missingRequiredFiles(dir, app) {
    const missing = [];
    for (const rel of app.state.requiredFiles || []) {
        if (!fs.existsSync(path.join(dir, rel))) missing.push(rel);
    }
    return missing;
}

async function cmdPack(args) {
    const { dir, app } = profileContext(args);
    const staging = path.resolve(String(args.staging || path.join(dir, 'staging')));
    const force = args.force === true || args.force === '1';
    const missing = missingRequiredFiles(dir, app);
    if (missing.length) {
        const rel = missing[0];
        if (rel === '.env') throw new Error('.env tidak ditemukan di ' + dir);
        throw new Error(`file state wajib ${rel} tidak ditemukan di ${dir}`);
    }
    if (app.state.authDir && app.state.requireAuthCreds) {
        if (!fs.existsSync(credsPath(dir, app))) {
            const msg = app.state.authDir === 'auth_info_baileys'
                ? 'auth creds.json tidak ditemukan di '
                : `auth ${app.state.authDir}/creds.json tidak ditemukan di `;
            throw new Error(msg + dir);
        }
        if (!validateCredsAt(dir, app)) {
            throw new Error(`${app.state.authDir}/creds.json sedang tidak valid/tidak bisa dibaca`);
        }
    }
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(staging, 0o700); } catch {}

    runHook(app.state.prePackCommand, dir, 'prePackCommand', app);

    const extraPaths = extraPathsFor(dir, app, args);
    const fingerprint = computeFingerprint(dir, extraPaths, app);
    const lastPackFile = path.join(staging, 'last_pack.json');
    let lastPack = null;
    try { lastPack = JSON.parse(fs.readFileSync(lastPackFile, 'utf8')); } catch {}
    if (!force && lastPack && lastPack.fingerprint === fingerprint && lastPack.file && fs.existsSync(lastPack.file)) {
        console.log(JSON.stringify({
            ok: true,
            changed: false,
            profile: app.profile,
            fingerprint,
            sha256: lastPack.sha256,
            bytes: lastPack.bytes,
            packedAt: lastPack.packedAt,
            file: lastPack.file,
            host: os.hostname(),
            dir,
        }));
        return;
    }

    for (const name of fs.readdirSync(staging)) {
        if (/^snap-.*\.tar\.gz(\.tmp.*)?$/.test(name)) {
            try { fs.unlinkSync(path.join(staging, name)); } catch {}
        }
    }

    const dbInfo = await validateDbState(dir, app);

    // Semua entri di-stage ke satu direktori lalu diarsipkan dengan satu -C
    // (portabel untuk GNU tar maupun busybox tar).
    const includedTop = [];
    const stageRoot = path.join(staging, `.stage-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
    const outFile = path.resolve(String(args.out || path.join(staging, `snap-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`)));
    fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
    const tmpOut = `${outFile}.tmp-${process.pid}`;
    try {
        const authAbs = authDirAbs(dir, app);
        if (authAbs && fs.existsSync(authAbs)) {
            for (const rel of listAuthFiles(authAbs)) {
                const src = path.join(authAbs, rel);
                const dst = path.join(stageRoot, app.state.authDir, rel);
                fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
                try { fs.copyFileSync(src, dst); fs.chmodSync(dst, 0o600); } catch {}
            }
            includedTop.push(app.state.authDir);
        }
        for (const name of app.state.files) {
            const src = path.join(dir, name);
            if (!fs.existsSync(src)) continue;
            const dst = path.join(stageRoot, name);
            fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
            fs.copyFileSync(src, dst);
            try { fs.chmodSync(dst, 0o600); } catch {}
            if (!includedTop.includes(name)) includedTop.push(name);
        }
        for (const [top, root] of Object.entries(extraPaths)) {
            if (!fs.existsSync(root)) continue;
            await stageExtraTree(root, path.join(stageRoot, top));
            if (!includedTop.includes(top)) includedTop.push(top);
        }
        if (!includedTop.length) {
            if (!app.state.allowEmpty) throw new Error(`tidak ada state yang bisa di-snapshot di ${dir}`);
            // Arsip tar kosong valid (dua blok 512 byte nol) di-gzip. Jangan memakai
            // `tar -T /dev/null` karena busybox tar menolaknya ("empty archive").
            fs.writeFileSync(tmpOut, zlib.gzipSync(Buffer.alloc(1024)), { mode: 0o600 });
        } else {
            runTar(['-czf', tmpOut, ...tarExcludeArgs(), '-C', stageRoot, ...includedTop]);
        }
        fs.chmodSync(tmpOut, 0o600);
        fs.renameSync(tmpOut, outFile);
    } catch (err) {
        try { fs.unlinkSync(tmpOut); } catch {}
        throw err;
    } finally {
        try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch {}
    }
    const sha256 = sha256File(outFile);
    const bytes = fs.statSync(outFile).size;
    const packedAt = Date.now();
    const meta = {
        version: 1,
        profile: app.profile,
        fingerprint,
        packedAt,
        file: outFile,
        sha256,
        bytes,
        db: dbInfo.counts,
        users: dbInfo.users,
        botNumbers: readCredsNumbers(dir, app),
        included: includedTop,
        host: os.hostname(),
    };
    atomicWriteJson(lastPackFile, meta);
    console.log(JSON.stringify({
        ok: true,
        changed: true,
        profile: app.profile,
        fingerprint,
        file: outFile,
        sha256,
        bytes,
        packedAt,
        host: os.hostname(),
        dir,
        db: dbInfo.counts,
        users: dbInfo.users,
        botNumbers: meta.botNumbers,
        included: includedTop,
    }));
}

function listTarEntries(tarfile, app, { allowEmpty = false } = {}) {
    const listing = runTar(['-tzf', tarfile]).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!listing.length) {
        if (allowEmpty) return listing;
        throw new Error('arsip kosong');
    }
    const stateFiles = new Set(app.state.files || []);
    const authDir = app.state.authDir;
    const extraTops = Object.keys(app.state.extraDirs || {});
    const isAllowed = (entry) => {
        if (entry.includes('\\')) return false;
        const clean = entry.replace(/\/+$/, '');
        if (!clean) return false;
        if (clean === 'bot.db') return true;
        if (stateFiles.has(clean)) return true;
        // Direktori induk dari file state bernested (mis. config/app.json).
        for (const rel of stateFiles) {
            if (rel.startsWith(`${clean}/`)) return true;
        }
        if (authDir && (clean === authDir || entry.startsWith(`${authDir}/`))) return true;
        for (const top of extraTops) {
            if (clean === top || entry.startsWith(`${top}/`)) return true;
        }
        return false;
    };
    for (const entry of listing) {
        if (entry.startsWith('/') || entry.includes('\\') || /(^|\/)\.\.($|\/)/.test(entry)) {
            throw new Error(`path arsip terlarang: ${entry}`);
        }
        if (!isAllowed(entry)) throw new Error(`entri arsip terlarang: ${entry}`);
    }
    const verboseLines = runTar(['-tvzf', tarfile]).stdout.split('\n').filter(Boolean);
    for (const line of verboseLines) {
        const kind = line[0];
        if (kind !== '-' && kind !== 'd') throw new Error('arsip memuat symlink/hardlink/tipe tidak didukung');
    }
    return listing;
}

async function cmdExtract(args) {
    const tarfile = args._[1] || args.file;
    if (!tarfile) throw new Error('pemakaian: extract <tarfile> --dir DIR');
    const { dir, app } = profileContext(args);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entries = listTarEntries(tarfile, app, { allowEmpty: app.state.allowEmpty });
    const authDir = app.state.authDir;

    const restoreTmp = path.join(dir, `.restore-tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
    fs.mkdirSync(restoreTmp, { recursive: true, mode: 0o700 });
    const backups = [];
    try {
        const oldUmask = process.umask(0o077);
        try {
            runTar(['-xzf', tarfile, '-C', restoreTmp, '--no-same-owner']);
        } finally {
            process.umask(oldUmask);
        }
        for (const rel of app.state.requiredFiles || []) {
            if (!fs.existsSync(path.join(restoreTmp, rel))) {
                if (rel === '.env') throw new Error('.env tidak ada di arsip');
                throw new Error(`${rel} tidak ada di arsip`);
            }
        }
        if (authDir && app.state.requireAuthCreds) {
            if (!fs.existsSync(path.join(restoreTmp, authDir, 'creds.json'))) {
                throw new Error(authDir === 'auth_info_baileys'
                    ? 'arsip tidak memuat auth creds.json'
                    : `arsip tidak memuat ${authDir}/creds.json`);
            }
            try { JSON.parse(fs.readFileSync(path.join(restoreTmp, authDir, 'creds.json'), 'utf8')); }
            catch { throw new Error('creds.json hasil ekstrak tidak valid'); }
        }
        for (const rel of app.state.files) {
            const p = path.join(restoreTmp, rel);
            if (fs.existsSync(p)) { try { fs.chmodSync(p, 0o600); } catch {} }
        }
        if (authDir && fs.existsSync(path.join(restoreTmp, authDir))) {
            for (const rel of listAuthFiles(path.join(restoreTmp, authDir))) {
                try { fs.chmodSync(path.join(restoreTmp, authDir, rel), 0o600); } catch {}
            }
            try { fs.chmodSync(path.join(restoreTmp, authDir), 0o700); } catch {}
        }

        const swapOne = (rel, isDir = false) => {
            const srcPath = path.join(restoreTmp, rel);
            if (!fs.existsSync(srcPath)) return;
            const dstPath = path.join(dir, rel);
            fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
            const token = crypto.randomBytes(3).toString('hex');
            const backupPath = path.join(dir, `.restore-prev-${path.basename(rel)}-${process.pid}-${token}`);
            let hadOld = false;
            if (fs.existsSync(dstPath)) {
                try { fs.rmSync(backupPath, { recursive: true, force: true }); } catch {}
                fs.renameSync(dstPath, backupPath);
                hadOld = true;
            }
            backups.push({ dstPath, backupPath, hadOld });
            fs.renameSync(srcPath, dstPath);
            if (isDir) { try { fs.chmodSync(dstPath, 0o700); } catch {} }
            else { try { fs.chmodSync(dstPath, 0o600); } catch {} }
        };

        for (const rel of app.state.files) {
            if (fs.existsSync(path.join(restoreTmp, rel))) swapOne(rel);
        }
        if (authDir && fs.existsSync(path.join(restoreTmp, authDir))) swapOne(authDir, true);
        if (fs.existsSync(path.join(restoreTmp, 'bot.db'))) {
            // Kompatibilitas arsip lama ber-bot.db (opsional diabaikan/disimpan cadangan)
            const oldDb = path.join(dir, 'bot.db');
            if (fs.existsSync(oldDb)) {
                try { fs.renameSync(oldDb, path.join(dir, `bot.db.legacy_restored_${Date.now()}`)); } catch {}
            }
        }

        const extraPaths = extraPathsFor(dir, app, args);
        for (const [top, dstTarget] of Object.entries(extraPaths)) {
            const srcExtra = path.join(restoreTmp, top);
            if (!fs.existsSync(srcExtra)) continue;
            // Profil WA lama: /data/workspace di-merge (file lain di luar snapshot,
            // mis. video/arsip lokal, tidak ikut terhapus). Direktori state lain
            // diganti atomik agar state lama yang sudah dihapus tidak tersisa.
            if (app.profile === 'whatsapp-bot' && top === 'workspace') {
                fs.mkdirSync(path.dirname(dstTarget), { recursive: true, mode: 0o700 });
                copySyncedTree(srcExtra, dstTarget);
                try { fs.chmodSync(dstTarget, 0o700); } catch {}
                continue;
            }
            const parent = path.dirname(dstTarget);
            fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
            const token = crypto.randomBytes(3).toString('hex');
            const backupPath = path.join(parent, `.restore-prev-${top}-${process.pid}-${token}`);
            let hadOld = false;
            if (fs.existsSync(dstTarget)) {
                try { fs.rmSync(backupPath, { recursive: true, force: true }); } catch {}
                fs.renameSync(dstTarget, backupPath);
                hadOld = true;
            }
            backups.push({ dstPath: dstTarget, backupPath, hadOld });
            copySyncedTree(srcExtra, dstTarget);
            try { fs.chmodSync(dstTarget, 0o700); } catch {}
        }

        for (const b of backups) {
            try { fs.rmSync(b.backupPath, { recursive: true, force: true }); } catch {}
        }
        try { fs.unlinkSync(path.join(dir, 'staging', 'last_pack.json')); } catch {}
        loadEnvIntoProcess(dir);
        if (app.state.postExtractCommand) {
            runHook(app.state.postExtractCommand, dir, 'postExtractCommand', app);
        }
        const dbInfo = await validateDbState(dir, app);
        const host = os.hostname();
        console.log(JSON.stringify({
            ok: true,
            profile: app.profile,
            dir,
            host,
            restoredAt: Date.now(),
            sha256: sha256File(tarfile),
            bytes: fs.statSync(tarfile).size,
            db: dbInfo.counts,
            usersCount: dbInfo.users.length,
        }));
    } catch (err) {
        for (const b of backups.slice().reverse()) {
            try {
                if (fs.existsSync(b.dstPath)) fs.rmSync(b.dstPath, { recursive: true, force: true });
                if (b.hadOld && fs.existsSync(b.backupPath)) fs.renameSync(b.backupPath, b.dstPath);
            } catch {}
        }
        throw err;
    } finally {
        try { fs.rmSync(restoreTmp, { recursive: true, force: true }); } catch {}
    }
}

function canRun(cmd, args = ['--version']) {
    if (!cmd) return false;
    const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'ignore', 'ignore'] });
    return !res.error && res.status === 0;
}

async function cmdInfo(args) {
    const { dir, app } = profileContext(args);
    // Muat .env proyek agar probe PostgreSQL memakai DATABASE_URL yang benar.
    loadEnvIntoProcess(dir);
    const info = {
        ok: true,
        profile: app.profile,
        profileName: app.name,
        dir,
        host: os.hostname(),
        nodeVersion: process.version,
        platform: `${process.platform}-${process.arch}`,
        postgres: { connected: false, counts: null, required: app.postgres.required === true, used: false },
        state: { files: {}, requiredOk: true, missing: [] },
        env: { exists: false },
        auth: { exists: false, credsValid: false, files: 0, required: !!(app.state.authDir && app.state.requireAuthCreds) },
        deps: {},
        packages: {},
        tools: {},
        dirWritable: false,
        tmpWritable: false,
    };
    try { fs.accessSync(dir, fs.constants.W_OK); info.dirWritable = true; } catch {}
    const tmpDir = process.env.TMPDIR || app.node.tmpDir || '/data/tmp';
    try { fs.accessSync(tmpDir, fs.constants.W_OK); info.tmpWritable = true; } catch {}

    if (usesPostgres(app)) {
        info.postgres.used = true;
        const probe = await probeDb(dir, app);
        info.postgres.connected = probe.connected;
        info.postgres.counts = probe.counts;
    }

    const requiredSet = new Set(app.state.requiredFiles || []);
    const checked = new Set();
    for (const rel of app.state.files) {
        const exists = fs.existsSync(path.join(dir, rel));
        info.state.files[rel] = exists;
        checked.add(rel);
        if (requiredSet.has(rel) && !exists) info.state.missing.push(rel);
    }
    for (const rel of app.state.requiredFiles || []) {
        if (!checked.has(rel) && !fs.existsSync(path.join(dir, rel))) info.state.missing.push(rel);
    }
    info.state.requiredOk = info.state.missing.length === 0;
    info.env.exists = fs.existsSync(path.join(dir, '.env'));

    if (app.state.authDir) {
        const authAbs = path.join(dir, app.state.authDir);
        info.auth.exists = fs.existsSync(authAbs);
        info.auth.files = info.auth.exists ? listAuthFiles(authAbs).length : 0;
        try {
            JSON.parse(fs.readFileSync(path.join(authAbs, 'creds.json'), 'utf8'));
            info.auth.credsValid = true;
        } catch {}
    }

    for (const pkg of app.checks.deps || []) {
        let ok = false;
        try {
            require.resolve(pkg, { paths: [dir] });
            ok = true;
        } catch {}
        info.packages[pkg] = ok;
        info.deps[DEP_ALIASES[pkg] || pkg] = ok;
    }

    const toolChecks = app.checks.toolChecks || {};
    for (const [name, check] of Object.entries(toolChecks)) {
        let ok = false;
        if (check.type === 'exists') {
            const target = path.isAbsolute(check.path) ? check.path : path.resolve(dir, check.path);
            ok = fs.existsSync(target);
        } else {
            const target = check.path || check.command;
            const cmdArgs = Array.isArray(check.args) && check.args.length ? check.args : ['--version'];
            ok = canRun(target, cmdArgs);
        }
        info.tools[name] = ok;
    }
    for (const name of LEGACY_TOOLS) {
        if (!(name in info.tools)) info.tools[name] = false;
    }

    info.lastPack = (() => {
        try {
            const p = JSON.parse(fs.readFileSync(path.join(dir, 'staging', 'last_pack.json'), 'utf8'));
            return { packedAt: p.packedAt || 0, sha256: p.sha256 || '', bytes: p.bytes || 0, db: p.db || null };
        } catch { return null; }
    })();
    console.log(JSON.stringify(info));
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const cmd = args._[0];
    if (cmd === 'pack') await cmdPack(args);
    else if (cmd === 'extract') await cmdExtract(args);
    else if (cmd === 'info') await cmdInfo(args);
    else if (cmd === 'fingerprint') {
        const { dir, app } = profileContext(args);
        console.log(JSON.stringify({ ok: true, profile: app.profile, fingerprint: computeFingerprint(dir, extraPathsFor(dir, app, args), app) }));
    } else {
        console.error('Pemakaian: node state_snapshot.mjs <pack|extract|info|fingerprint> [--dir DIR] [--config FILE] [--out FILE] [--force]');
        process.exit(2);
    }
}

main().catch((err) => {
    const message = String(err?.message || err).replace(/ibk_[A-Za-z0-9._-]+/g, '[redacted]');
    console.error(JSON.stringify({ ok: false, error: message }));
    process.exit(1);
});
