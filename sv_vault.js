// ===== sv_vault.js — Vault snapshot terenkripsi (AES-256-GCM) di vps-bot =====
// Menyimpan beberapa revisi tar state bot (bot.db konsisten + auth + .env +
// file state JSON) dalam bentuk terenkripsi. Kunci vault tidak pernah dikirim
// ke Instabox; hanya supervisor di vps-bot yang bisa membuka/menulis vault.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const MAGIC = Buffer.from('SVVAULT1', 'ascii');
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function atomicWrite(file, data, mode = 0o600) {
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, data, { mode });
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, file);
}

function loadManifest(file) {
    try {
        const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (raw && raw.version === 1 && Array.isArray(raw.revisions)) {
            raw.revisions = raw.revisions.filter((r) => r && typeof r.id === 'string' && typeof r.sha256 === 'string' && Number(r.bytes) >= 0);
            return raw;
        }
    } catch {}
    return { version: 1, updatedAt: 0, revisions: [] };
}

export function createVault({
    dir,
    keyFile,
    maxRevisions = 12,
    now = Date.now,
    logger = () => {},
} = {}) {
    if (!dir) throw new Error('vault: dir wajib diisi');
    const vaultDir = path.resolve(dir);
    const keyPath = path.resolve(keyFile || path.join(vaultDir, 'vault.key'));
    const manifestPath = path.join(vaultDir, 'manifest.json');
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });

    let key = null;
    function loadKey() {
        if (key) return key;
        try {
            const text = fs.readFileSync(keyPath, 'utf8').trim();
            const buf = Buffer.from(text, 'hex');
            if (buf.length === KEY_LEN) {
                key = buf;
                try { fs.chmodSync(keyPath, 0o600); } catch {}
                return key;
            }
        } catch {}
        const fresh = crypto.randomBytes(KEY_LEN);
        atomicWrite(keyPath, fresh.toString('hex') + '\n', 0o600);
        key = fresh;
        logger('vault: kunci baru dibuat (mode 600)');
        return key;
    }

    function encrypt(plain) {
        const iv = crypto.randomBytes(IV_LEN);
        const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
        cipher.setAAD(MAGIC);
        const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
        const tag = cipher.getAuthTag();
        return Buffer.concat([MAGIC, iv, tag, ciphertext]);
    }

    function decrypt(blob) {
        if (!Buffer.isBuffer(blob) || blob.length < MAGIC.length + IV_LEN + TAG_LEN) {
            throw new Error('vault: blob tidak valid');
        }
        if (!blob.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('vault: format blob tidak dikenal');
        let offset = MAGIC.length;
        const iv = blob.subarray(offset, offset + IV_LEN); offset += IV_LEN;
        const tag = blob.subarray(offset, offset + TAG_LEN); offset += TAG_LEN;
        const ciphertext = blob.subarray(offset);
        const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), iv);
        decipher.setAAD(MAGIC);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    }

    function blobFile(id) {
        return path.join(vaultDir, `${id}.svv`);
    }

    function listRevisions() {
        const manifest = loadManifest(manifestPath);
        return manifest.revisions
            .filter((r) => fs.existsSync(blobFile(r.id)))
            .slice()
            .sort((a, b) => (Number(b.createdAt) - Number(a.createdAt)) || String(b.id).localeCompare(String(a.id)));
    }

    function getRevision(id) {
        const manifest = loadManifest(manifestPath);
        const entry = manifest.revisions.find((r) => r.id === id);
        if (!entry) throw new Error('vault: revisi tidak ditemukan');
        const blob = fs.readFileSync(blobFile(entry.id));
        const plain = decrypt(blob);
        const digest = sha256Hex(plain);
        if (digest !== entry.sha256) throw new Error('vault: digest revisi tidak cocok');
        if (Number(entry.bytes) >= 0 && plain.length !== Number(entry.bytes)) throw new Error('vault: ukuran revisi tidak cocok');
        return { entry: { ...entry }, buffer: plain };
    }

    function getLatestValid() {
        for (const entry of listRevisions()) {
            try {
                return getRevision(entry.id);
            } catch (err) {
                logger('vault: revisi', entry.id, 'tidak valid, coba revisi sebelumnya:', String(err?.message || err).slice(0, 120));
            }
        }
        return null;
    }

    function saveManifest(manifest) {
        manifest.updatedAt = now();
        atomicWrite(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 0o600);
    }

    function prune(manifest) {
        const limit = Math.max(1, Number(maxRevisions) || 1);
        const sorted = manifest.revisions.slice().sort((a, b) => Number(a.createdAt) - Number(b.createdAt) || String(a.id).localeCompare(String(b.id)));
        const remove = sorted.length > limit ? sorted.slice(0, sorted.length - limit) : [];
        if (!remove.length) return [];
        const keepIds = new Set(sorted.slice(-limit).map((r) => r.id));
        for (const entry of remove) {
            try { fs.unlinkSync(blobFile(entry.id)); } catch {}
        }
        // Bersihkan blob yatim yang tidak ada di manifest/keep.
        try {
            for (const name of fs.readdirSync(vaultDir)) {
                if (!name.endsWith('.svv')) continue;
                const id = name.slice(0, -4);
                if (!keepIds.has(id)) { try { fs.unlinkSync(path.join(vaultDir, name)); } catch {} }
            }
        } catch {}
        manifest.revisions = manifest.revisions.filter((r) => keepIds.has(r.id));
        return remove.map((r) => r.id);
    }

    function putRevision({ buffer, meta = {} } = {}) {
        if (!Buffer.isBuffer(buffer)) throw new Error('vault: buffer wajib Buffer');
        const createdAt = now();
        const id = `${createdAt}-${crypto.randomBytes(3).toString('hex')}`;
        const encrypted = encrypt(buffer);
        atomicWrite(blobFile(id), encrypted, 0o600);
        const safeMeta = {};
        for (const [k, v] of Object.entries(meta || {})) {
            if (['id', 'createdAt', 'sha256', 'bytes', 'encryptedBytes'].includes(k)) continue;
            if (v === undefined) continue;
            safeMeta[k] = v;
        }
        const entry = {
            id,
            createdAt,
            sha256: sha256Hex(buffer),
            bytes: buffer.length,
            encryptedBytes: encrypted.length,
            ...safeMeta,
        };
        const manifest = loadManifest(manifestPath);
        manifest.revisions.push(entry);
        prune(manifest);
        saveManifest(manifest);
        return { ...entry };
    }

    function info() {
        const revisions = listRevisions();
        const latest = revisions[0] || null;
        return {
            dir: vaultDir,
            maxRevisions: Math.max(1, Number(maxRevisions) || 1),
            count: revisions.length,
            latest: latest ? {
                id: latest.id,
                createdAt: latest.createdAt,
                sha256: latest.sha256,
                bytes: latest.bytes,
                nodeId: latest.nodeId || '',
                reason: latest.reason || '',
            } : null,
            revisions: revisions.map((r) => ({
                id: r.id,
                createdAt: r.createdAt,
                sha256: r.sha256,
                bytes: r.bytes,
                nodeId: r.nodeId || '',
                reason: r.reason || '',
            })),
        };
    }

    return {
        dir: vaultDir,
        keyPath,
        listRevisions,
        getRevision,
        getLatestValid,
        putRevision,
        info,
        _internal: { encrypt, decrypt, loadKey },
    };
}

export default { createVault, sha256Hex };
