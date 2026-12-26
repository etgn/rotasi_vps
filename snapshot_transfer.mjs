#!/usr/bin/env node
// ===== snapshot_transfer.mjs — transfer snapshot terenkripsi lewat tunnel HTTPS =====
// Dijalankan di Instabox node (butuh node_config.json: tunnelUrl, nodeId, nodeToken,
// snapshotKey). Format amplop: "SVSNAP1" (7) + IV (12) + GCM tag (16) + ciphertext.
// Isi snapshot (bot.db, auth, .env) tidak pernah tampil di log/argumen/Cloudflare.
// Perintah:
//   upload <file> [--config /data/home/bot_wa/node_config.json]
//   download <outfile> --id <id> --sha256 <sha256> [--config ...]

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const MAGIC = Buffer.from('SVSNAP1');
const IV_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + IV_LEN + TAG_LEN;
const MAX_BYTES = 32 * 1024 * 1024;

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

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadConfig(configPath) {
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const tunnelUrl = String(cfg?.tunnelUrl || '').trim().replace(/\/+$/, '');
    const nodeId = String(cfg?.nodeId || '').trim();
    const nodeToken = String(cfg?.nodeToken || '').trim();
    const keyB64 = String(cfg?.snapshotKey || '').trim();
    if (!/^https?:\/\//i.test(tunnelUrl)) throw new Error('tunnelUrl tidak valid di config');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(nodeId)) throw new Error('nodeId tidak valid di config');
    if (nodeToken.length < 16) throw new Error('nodeToken tidak tersedia di config');
    const key = Buffer.from(keyB64, 'base64');
    if (key.length !== 32) throw new Error('snapshotKey tidak tersedia/tidak valid di config');
    return { tunnelUrl, nodeId, nodeToken, key };
}

function encryptBlob(plain, key) {
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([MAGIC, iv, tag, ct]);
}

function decryptBlob(blob, key) {
    if (!Buffer.isBuffer(blob) || blob.length < HEADER_LEN || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error('format snapshot terenkripsi tidak valid');
    }
    const iv = blob.subarray(MAGIC.length, MAGIC.length + IV_LEN);
    const tag = blob.subarray(MAGIC.length + IV_LEN, HEADER_LEN);
    const ct = blob.subarray(HEADER_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function authHeaders(cfg) {
    return {
        'x-sv-node': cfg.nodeId,
        'x-sv-internal': cfg.nodeToken,
    };
}

async function cmdUpload(args) {
    const file = args._[1];
    if (!file) throw new Error('pemakaian: upload <file>');
    const cfg = loadConfig(String(args.config || process.env.SV_NODE_CONFIG || '/data/home/bot_wa/node_config.json'));
    const plain = fs.readFileSync(file);
    if (plain.length > MAX_BYTES - HEADER_LEN) throw new Error('snapshot terlalu besar');
    const sha256 = sha256Hex(plain);
    const blob = encryptBlob(plain, cfg.key);
    const res = await fetch(`${cfg.tunnelUrl}/internal/snapshot/upload`, {
        method: 'POST',
        headers: {
            ...authHeaders(cfg),
            'content-type': 'application/octet-stream',
            'x-sv-plain-sha256': sha256,
        },
        body: blob,
        signal: AbortSignal.timeout(30000),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok || !data?.ok || !/^[a-f0-9]{24}$/.test(String(data?.id || ''))) {
        throw new Error(`upload HTTP ${res.status}: ${String(data?.error || 'gagal').slice(0, 160)}`);
    }
    if (data.sha256 && data.sha256 !== sha256Hex(blob)) throw new Error('verifikasi sha256 relay gagal');
    console.log(JSON.stringify({
        ok: true,
        id: data.id,
        nodeId: cfg.nodeId,
        plainBytes: plain.length,
        bytes: blob.length,
        sha256,
        relayBytes: Number(data.bytes) || 0,
    }));
}

async function cmdDownload(args) {
    const out = args._[1] || args.out;
    const id = String(args.id || '').trim();
    const expected = String(args.sha256 || '').trim().toLowerCase();
    if (!out) throw new Error('pemakaian: download <outfile> --id ID --sha256 HASH');
    if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('id tidak valid');
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('sha256 tujuan tidak valid');
    const cfg = loadConfig(String(args.config || process.env.SV_NODE_CONFIG || '/data/home/bot_wa/node_config.json'));
    const res = await fetch(`${cfg.tunnelUrl}/internal/snapshot/download/${id}`, {
        headers: authHeaders(cfg),
        signal: AbortSignal.timeout(45000),
    });
    if (!res.ok) {
        let msg = '';
        try { msg = String((await res.json())?.error || ''); } catch {}
        throw new Error(`download HTTP ${res.status}: ${String(msg || 'gagal').slice(0, 160)}`);
    }
    const ab = await res.arrayBuffer();
    if (ab.byteLength > MAX_BYTES) throw new Error('snapshot terlalu besar');
    const blob = Buffer.from(ab);
    const plain = decryptBlob(blob, cfg.key);
    const digest = sha256Hex(plain);
    if (digest !== expected) throw new Error('sha256 snapshot tidak cocok setelah dekripsi');
    fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
    const tmp = `${out}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, plain, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, out);
    console.log(JSON.stringify({
        ok: true,
        file: out,
        bytes: plain.length,
        sha256: digest,
        nodeId: cfg.nodeId,
    }));
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const cmd = args._[0];
    if (cmd === 'upload') await cmdUpload(args);
    else if (cmd === 'download') await cmdDownload(args);
    else {
        console.error('Pemakaian: node snapshot_transfer.mjs <upload|download> ...');
        process.exit(2);
    }
}

main().catch((err) => {
    const message = String(err?.message || err).replace(/ibk_[A-Za-z0-9._-]+/g, '[redacted]');
    console.error(JSON.stringify({ ok: false, error: message }));
    process.exit(1);
});
