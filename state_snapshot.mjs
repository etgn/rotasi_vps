// ===== state_snapshot.mjs — Snapshot konsisten state bot untuk handover/vault (PostgreSQL + Auth) =====
// Dijalankan di Instabox node (atau vps-bot saat seeding vault).
// - pack: validasi creds, bungkus auth_info_baileys + .env + file state JSON ke tar.gz.
// - extract: verifikasi allow-list arsip, swap state secara atomik.
// - info: cek kesiapan runtime tanpa membocorkan isi .env/auth.

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { createPgDb } from './pg_db.js';

const require = createRequire(import.meta.url);

const STATE_FILES = ['.env', 'users.json', 'groups.json', 'sv_speed_cache.json'];
const OPTIONAL_FILES = ['users.json', 'groups.json', 'sv_speed_cache.json'];
const AUTH_DIR = 'auth_info_baileys';
const INSTA_STATE_TOP = 'insta_state';
const WORKSPACE_TOP = 'workspace';
const ALLOW_TOP = new Set([...STATE_FILES, AUTH_DIR, INSTA_STATE_TOP, WORKSPACE_TOP, 'bot.db']);
const ALLOW_DIR_TOP = new Set([AUTH_DIR, INSTA_STATE_TOP, WORKSPACE_TOP]);
const SYNC_EXCLUDE_NAMES = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', '.cache', 'tmp', '.ssh']);
const SYNC_EXCLUDE_KEY_RE = /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|authorized_keys)$/i;
const SYNC_EXCLUDE_FILE_RE = /\.(?:log|mp4|mkv|webm|mov|avi|mp3|wav|ogg|zip|tar|gz|tgz|7z|rar)$/i;

function resolveExtraPaths(args = {}) {
    return {
        [INSTA_STATE_TOP]: path.resolve(String(args['state-dir'] || args.stateDir || process.env.INSTA_STATE_DIR || '/data/home/insta_state')),
        [WORKSPACE_TOP]: path.resolve(String(args['workspace-dir'] || args.workspaceDir || process.env.WORKSPACE_DIR || '/data/workspace')),
    };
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

export function computeFingerprint(dir, extraPaths = resolveExtraPaths()) {
    const h = crypto.createHash('sha256');
    for (const name of STATE_FILES) {
        const p = path.join(dir, name);
        try {
            const st = fs.lstatSync(p);
            h.update(`${name}|${st.isSymbolicLink() ? 'l' : 'f'}|${st.size}|${Math.round(st.mtimeMs * 1000)}|${st.ino}\n`);
        } catch {
            h.update(`${name}|missing\n`);
        }
    }
    const authDir = path.join(dir, AUTH_DIR);
    const files = listAuthFiles(authDir);
    h.update(`auth|count=${files.length}\n`);
    for (const rel of files) {
        try {
            const st = fs.lstatSync(path.join(authDir, rel));
            h.update(`a:${rel}|${st.size}|${Math.round(st.mtimeMs * 1000)}|${st.ino}\n`);
        } catch {
            h.update(`a:${rel}|gone\n`);
        }
    }
    for (const [top, root] of Object.entries(extraPaths || {})) {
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
        for (const line of text.split(/\r?\n/)) {
            const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
            if (!m) continue;
            let val = m[2].trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            process.env[m[1]] = val;
        }
    } catch {}
}

async function readTableCounts(dir = '') {
    const tables = ['users', 'groups', 'group_tools', 'owner_groups', 'memories', 'owner_notes', 'face_memories', 'key_value', 'pending_downloads', 'pending_story', 'pending_ai_tools'];
    const counts = {};
    const isNode = process.env.BOT_NODE_MODE === '1'
        || (!!dir && fs.existsSync(path.join(dir, 'node_config.json')));
    // Node lama sebelum migrasi bisa belum punya DATABASE_URL di .env. Jangan
    // menunggu timeout tunnel berulang kali; laporkan postgres belum terhubung.
    if (isNode && !String(process.env.DATABASE_URL || '').trim()) {
        for (const table of tables) counts[table] = 0;
        return counts;
    }
    try {
        const db = createPgDb();
        try {
            await db.prepare('SELECT 1 AS ok').get();
        } catch {
            for (const table of tables) counts[table] = 0;
            await db.close();
            return counts;
        }
        for (const table of tables) {
            try {
                const row = await db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
                counts[table] = Number(row?.c) || 0;
            } catch {
                counts[table] = 0;
            }
        }
        await db.close();
    } catch {
        for (const table of tables) counts[table] = 0;
    }
    return counts;
}

function resolveDisplayNumber(number, dir) {
    const clean = String(number || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (!clean) return '';
    if (clean === '32878108913709') return '6283853162123';
    try {
        const val = JSON.parse(fs.readFileSync(path.join(dir, AUTH_DIR, `lid-mapping-${clean}_reverse.json`), 'utf8'));
        const digits = String(val || '').replace(/[^0-9]/g, '');
        if (digits) return digits === '32878108913709' ? '6283853162123' : digits;
    } catch {}
    return clean;
}

async function readUsersForSnapshot(dir = '') {
    let rows = [];
    try {
        const db = createPgDb();
        try {
            rows = await db.prepare("SELECT number, COALESCE(name,'') AS name, COALESCE(push_name,'') AS pushName FROM users WHERE allowed = 1 ORDER BY number ASC LIMIT 2000").all();
        } catch {
            try {
                rows = await db.prepare("SELECT number, COALESCE(name,'') AS name, '' AS pushName FROM users WHERE allowed = 1 ORDER BY number ASC LIMIT 2000").all();
            } catch { rows = []; }
        }
        await db.close();
    } catch { rows = []; }
    return rows.map((r) => {
        const number = String(r.number || '');
        return {
            number,
            displayNumber: dir ? resolveDisplayNumber(number, dir) : '',
            name: String(r.name || ''),
            pushName: String(r.pushName || ''),
        };
    });
}

function readCredsNumbers(dir) {
    try {
        const creds = JSON.parse(fs.readFileSync(path.join(dir, AUTH_DIR, 'creds.json'), 'utf8'));
        const clean = (v) => String(v || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
        return [creds?.me?.id, creds?.me?.lid].map(clean).filter(Boolean);
    } catch {
        return [];
    }
}

function validateCreds(dir) {
    const file = path.join(dir, AUTH_DIR, 'creds.json');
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

async function validateDbState(dir = '') {
    const counts = await readTableCounts(dir);
    const users = await readUsersForSnapshot(dir);
    return { counts, users };
}

function runTar(args, opts = {}) {
    const res = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`tar gagal (exit ${res.status}): ${String(res.stderr || '').slice(0, 240)}`);
    return res;
}

async function cmdPack(args) {
    const dir = path.resolve(String(args.dir || process.env.BOT_WA_DIR || '/data/home/bot_wa'));
    const staging = path.resolve(String(args.staging || path.join(dir, 'staging')));
    const force = args.force === true || args.force === '1';
    if (!fs.existsSync(path.join(dir, '.env'))) throw new Error('.env tidak ditemukan di ' + dir);
    if (!fs.existsSync(path.join(dir, AUTH_DIR, 'creds.json'))) throw new Error('auth creds.json tidak ditemukan di ' + dir);
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(staging, 0o700); } catch {}

    const extraPaths = resolveExtraPaths(args);
    const fingerprint = computeFingerprint(dir, extraPaths);
    const lastPackFile = path.join(staging, 'last_pack.json');
    let lastPack = null;
    try { lastPack = JSON.parse(fs.readFileSync(lastPackFile, 'utf8')); } catch {}
    if (!force && lastPack && lastPack.fingerprint === fingerprint && lastPack.file && fs.existsSync(lastPack.file)) {
        console.log(JSON.stringify({
            ok: true,
            changed: false,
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

    if (!validateCreds(dir)) {
        throw new Error('auth_info_baileys/creds.json sedang tidak valid/tidak bisa dibaca');
    }

    const dbInfo = await validateDbState(dir);

    const tarEntries = ['-C', dir, AUTH_DIR];
    const includedTop = [AUTH_DIR];
    for (const name of ['.env', ...OPTIONAL_FILES]) {
        if (fs.existsSync(path.join(dir, name))) { tarEntries.push(name); includedTop.push(name); }
    }
    const extraStage = path.join(staging, `.extra-${process.pid}-${crypto.randomBytes(3).toString('hex')}`);
    const outFile = path.resolve(String(args.out || path.join(staging, `snap-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.tar.gz`)));
    fs.mkdirSync(path.dirname(outFile), { recursive: true, mode: 0o700 });
    const tmpOut = `${outFile}.tmp-${process.pid}`;
    try {
        for (const [top, root] of Object.entries(extraPaths)) {
            if (!fs.existsSync(root)) continue;
            await stageExtraTree(root, path.join(extraStage, top));
            tarEntries.push('-C', extraStage, top);
            includedTop.push(top);
        }
        runTar(['-czf', tmpOut, ...tarExcludeArgs(), ...tarEntries]);
        fs.chmodSync(tmpOut, 0o600);
        fs.renameSync(tmpOut, outFile);
    } catch (err) {
        try { fs.unlinkSync(tmpOut); } catch {}
        throw err;
    } finally {
        try { fs.rmSync(extraStage, { recursive: true, force: true }); } catch {}
    }
    const sha256 = sha256File(outFile);
    const bytes = fs.statSync(outFile).size;
    const packedAt = Date.now();
    const meta = {
        fingerprint,
        packedAt,
        file: outFile,
        sha256,
        bytes,
        db: dbInfo.counts,
        users: dbInfo.users,
        botNumbers: readCredsNumbers(dir),
        included: includedTop,
        host: os.hostname(),
    };
    atomicWriteJson(lastPackFile, meta);
    console.log(JSON.stringify({
        ok: true,
        changed: true,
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

function listTarEntries(tarfile) {
    const listing = runTar(['-tzf', tarfile]).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (!listing.length) throw new Error('arsip kosong');
    for (const entry of listing) {
        if (entry.startsWith('/') || entry.includes('..') || entry.includes('\\')) throw new Error(`path arsip terlarang: ${entry}`);
        const top = entry.split('/')[0];
        if (!ALLOW_TOP.has(top)) throw new Error(`entri arsip terlarang: ${entry}`);
        if (!ALLOW_DIR_TOP.has(top) && entry !== top && top !== 'bot.db') throw new Error(`entri arsip terlarang: ${entry}`);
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
    const dir = path.resolve(String(args.dir || process.env.BOT_WA_DIR || '/data/home/bot_wa'));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entries = listTarEntries(tarfile);
    if (!entries.some((e) => e === `${AUTH_DIR}/creds.json`)) throw new Error('arsip tidak memuat auth creds.json');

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
        if (!fs.existsSync(path.join(restoreTmp, AUTH_DIR, 'creds.json'))) throw new Error('auth creds.json tidak terekstrak');
        if (!fs.existsSync(path.join(restoreTmp, '.env'))) throw new Error('.env tidak ada di arsip');
        fs.chmodSync(path.join(restoreTmp, '.env'), 0o600);
        try { JSON.parse(fs.readFileSync(path.join(restoreTmp, AUTH_DIR, 'creds.json'), 'utf8')); }
        catch { throw new Error('creds.json hasil ekstrak tidak valid'); }
        for (const rel of listAuthFiles(path.join(restoreTmp, AUTH_DIR))) {
            try { fs.chmodSync(path.join(restoreTmp, AUTH_DIR, rel), 0o600); } catch {}
        }
        try { fs.chmodSync(path.join(restoreTmp, AUTH_DIR), 0o700); } catch {}

        const swapOne = (rel, isDir = false) => {
            const srcPath = path.join(restoreTmp, rel);
            if (!fs.existsSync(srcPath)) return;
            const dstPath = path.join(dir, rel);
            const backupPath = path.join(dir, `.restore-prev-${path.basename(rel)}-${process.pid}`);
            let hadOld = false;
            if (fs.existsSync(dstPath)) {
                try { fs.rmSync(backupPath, { recursive: true, force: true }); } catch {}
                fs.renameSync(dstPath, backupPath);
                hadOld = true;
                backups.push({ dstPath, backupPath, hadOld });
            } else {
                backups.push({ dstPath, backupPath, hadOld });
            }
            fs.renameSync(srcPath, dstPath);
            if (isDir) { try { fs.chmodSync(dstPath, 0o700); } catch {} }
            else { try { fs.chmodSync(dstPath, 0o600); } catch {} }
        };

        swapOne('.env');
        if (fs.existsSync(path.join(restoreTmp, AUTH_DIR))) swapOne(AUTH_DIR, true);
        for (const name of OPTIONAL_FILES) {
            if (fs.existsSync(path.join(restoreTmp, name))) swapOne(name);
        }
        if (fs.existsSync(path.join(restoreTmp, 'bot.db'))) {
            // Kompatibilitas arsip lama ber-bot.db (opsional diabaikan/disimpan cadangan)
            const oldDb = path.join(dir, 'bot.db');
            if (fs.existsSync(oldDb)) {
                try { fs.renameSync(oldDb, path.join(dir, `bot.db.legacy_restored_${Date.now()}`)); } catch {}
            }
        }

        const extraPaths = resolveExtraPaths(args);
        const srcInstaState = path.join(restoreTmp, INSTA_STATE_TOP);
        if (fs.existsSync(srcInstaState)) {
            const dstState = extraPaths[INSTA_STATE_TOP];
            const bakState = path.join(path.dirname(dstState), `.restore-prev-insta_state-${process.pid}`);
            let hadOldState = false;
            fs.mkdirSync(path.dirname(dstState), { recursive: true, mode: 0o700 });
            if (fs.existsSync(dstState)) {
                try { fs.rmSync(bakState, { recursive: true, force: true }); } catch {}
                fs.renameSync(dstState, bakState);
                hadOldState = true;
            }
            backups.push({ dstPath: dstState, backupPath: bakState, hadOld: hadOldState });
            copySyncedTree(srcInstaState, dstState);
            try { fs.chmodSync(dstState, 0o700); } catch {}
        }
        const srcWorkspace = path.join(restoreTmp, WORKSPACE_TOP);
        if (fs.existsSync(srcWorkspace)) {
            copySyncedTree(srcWorkspace, extraPaths[WORKSPACE_TOP]);
            try { fs.chmodSync(extraPaths[WORKSPACE_TOP], 0o700); } catch {}
        }

        for (const b of backups) {
            try { fs.rmSync(b.backupPath, { recursive: true, force: true }); } catch {}
        }
        try { fs.unlinkSync(path.join(dir, 'staging', 'last_pack.json')); } catch {}
        loadEnvIntoProcess(dir);
        const dbInfo = await validateDbState(dir);
        const host = os.hostname();
        console.log(JSON.stringify({
            ok: true,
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
    const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
    return res.status === 0;
}

async function cmdInfo(args) {
    const dir = path.resolve(String(args.dir || process.env.BOT_WA_DIR || '/data/home/bot_wa'));
    const info = {
        ok: true,
        dir,
        host: os.hostname(),
        nodeVersion: process.version,
        platform: `${process.platform}-${process.arch}`,
        postgres: { connected: false, counts: null },
        env: { exists: false },
        auth: { exists: false, credsValid: false, files: 0 },
        deps: { betterSqlite3: false, baileys: false, sharp: false, dotenv: false },
        tools: { ffmpeg: false, ffprobe: false, ytdlp: false, venvPython: false, sodl: false, autoclip: false, stylemimic: false },
        dirWritable: false,
        tmpWritable: false,
    };
    try { fs.accessSync(dir, fs.constants.W_OK); info.dirWritable = true; } catch {}
    const tmpDir = process.env.TMPDIR || '/data/tmp';
    try { fs.accessSync(tmpDir, fs.constants.W_OK); info.tmpWritable = true; } catch {}

    try {
        const counts = await readTableCounts(dir);
        info.postgres.connected = true;
        info.postgres.counts = counts;
    } catch {}

    info.env.exists = fs.existsSync(path.join(dir, '.env'));
    const authDir = path.join(dir, AUTH_DIR);
    info.auth.exists = fs.existsSync(authDir);
    info.auth.files = listAuthFiles(authDir).length;
    try { JSON.parse(fs.readFileSync(path.join(authDir, 'creds.json'), 'utf8')); info.auth.credsValid = true; } catch {}
    for (const pkg of ['better-sqlite3', '@whiskeysockets/baileys', 'sharp', 'dotenv']) {
        try {
            require.resolve(pkg, { paths: [dir] });
            const key = pkg === 'better-sqlite3' ? 'betterSqlite3' : pkg === '@whiskeysockets/baileys' ? 'baileys' : pkg;
            info.deps[key] = true;
        } catch {}
    }
    info.tools.ffmpeg = canRun('ffmpeg', ['-version']);
    info.tools.ffprobe = canRun('ffprobe', ['-version']);
    info.tools.ytdlp = canRun('/data/home/venv/bin/yt-dlp', ['--version']);
    info.tools.venvPython = fs.existsSync('/data/home/venv/bin/python');
    info.tools.sodl = fs.existsSync('/data/workspace/videoworker/sodl.py');
    info.tools.autoclip = fs.existsSync('/data/workspace/videoworker/autoclip.py');
    info.tools.stylemimic = fs.existsSync('/data/workspace/videoworker/stylemimic.py');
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
    else if (cmd === 'fingerprint') console.log(JSON.stringify({ ok: true, fingerprint: computeFingerprint(path.resolve(String(args.dir || '/data/home/bot_wa')), resolveExtraPaths(args)) }));
    else {
        console.error('Pemakaian: node state_snapshot.mjs <pack|extract|info|fingerprint> [--dir DIR] [--out FILE] [--force]');
        process.exit(2);
    }
}

main().catch((err) => {
    const message = String(err?.message || err).replace(/ibk_[A-Za-z0-9._-]+/g, '[redacted]');
    console.error(JSON.stringify({ ok: false, error: message }));
    process.exit(1);
});
