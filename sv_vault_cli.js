#!/usr/bin/env node
// ===== sv_vault_cli.js — Operasi manual vault snapshot terenkripsi =====
// Dipakai untuk seeding awal vault dan inspeksi revisi. Tidak pernah mencetak
// isi snapshot maupun kunci vault.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createVault, sha256Hex } from './sv_vault.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.SV_DATA_DIR || path.join(MODULE_DIR, 'sv_runtime');

function parseArgs(argv) {
    const out = { _: [], flags: {} };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const k = a.slice(2);
            const next = argv[i + 1];
            if (next === undefined || next.startsWith('--')) out.flags[k] = true;
            else { out.flags[k] = next; i++; }
        } else out._.push(a);
    }
    return out;
}

function createDefaultVault() {
    return createVault({
        dir: path.join(dataDir, 'vault'),
        keyFile: path.join(dataDir, 'vault', 'vault.key'),
        maxRevisions: Number(process.env.SV_VAULT_REVISIONS || 12),
    });
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const cmd = args._[0] || 'info';
    const vault = createDefaultVault();
    if (cmd === 'put') {
        const file = args._[1];
        if (!file) throw new Error('pemakaian: put <tarfile> [--node ID] [--reason seed]');
        const buffer = fs.readFileSync(file);
        const meta = {
            nodeId: String(args.flags.node || 'vps-bot'),
            reason: String(args.flags.reason || 'manual'),
            bytes: buffer.length,
        };
        const entry = vault.putRevision({ buffer, meta });
        console.log(JSON.stringify({
            ok: true,
            id: entry.id,
            sha256: entry.sha256,
            bytes: entry.bytes,
            encryptedBytes: entry.encryptedBytes,
            nodeId: entry.nodeId,
            reason: entry.reason,
            check: sha256Hex(buffer) === entry.sha256,
        }));
        return;
    }
    if (cmd === 'info' || cmd === 'list') {
        console.log(JSON.stringify({ ok: true, ...vault.info() }, null, 2));
        return;
    }
    if (cmd === 'get') {
        const id = args._[1];
        const out = args.flags.out || args._[2];
        if (!id || !out) throw new Error('pemakaian: get <id> --out <file>');
        const { entry, buffer } = vault.getRevision(id);
        fs.writeFileSync(out, buffer, { mode: 0o600 });
        console.log(JSON.stringify({ ok: true, id: entry.id, sha256: entry.sha256, bytes: entry.bytes, out }));
        return;
    }
    if (cmd === 'verify') {
        const latest = vault.getLatestValid();
        console.log(JSON.stringify({
            ok: !!latest,
            revision: latest ? { id: latest.entry.id, sha256: latest.entry.sha256, bytes: latest.entry.bytes, nodeId: latest.entry.nodeId || '', reason: latest.entry.reason || '', createdAt: latest.entry.createdAt } : null,
            count: vault.listRevisions().length,
        }));
        return;
    }
    throw new Error('perintah tidak dikenal: ' + cmd);
}

try {
    main();
} catch (err) {
    console.error(JSON.stringify({ ok: false, error: String(err?.message || err).replace(/[a-f0-9]{32,}/gi, '[redacted]').slice(0, 300) }));
    process.exit(1);
}
