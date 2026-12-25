#!/usr/bin/env node
// ===== instabox-machines.mjs — Tampilkan machine ID Instabox untuk tiap API key =====
// Membaca sv_runtime/instabox_keys.json (mode 600), memanggil GET /v1/machines
// untuk tiap node, lalu mencetak id/nama/state mesin. Tidak pernah mencetak API key.
// Hasil dipakai untuk mengisi sv_runtime/machine_ids.json.
//
// Pemakaian: node scripts/instabox-machines.mjs [--keys /root/bot_wa/sv_runtime/instabox_keys.json]

import fs from 'fs';

const args = process.argv.slice(2);
let keysFile = '/root/bot_wa/sv_runtime/instabox_keys.json';
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--keys' && args[i + 1]) { keysFile = args[i + 1]; i++; }
    else if (args[i] === '-h' || args[i] === '--help') {
        console.log('Pemakaian: node scripts/instabox-machines.mjs [--keys FILE]');
        process.exit(0);
    }
}
const NODE_IDS = ['vps-insta', 'vps-insta-2', 'vps-insta-3', 'vps-insta-4'];
const API_BASE = process.env.INSTABOX_API_BASE || 'https://api.instabox.sh';

let keys = {};
try { keys = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch (err) {
    console.error(`Gagal membaca ${keysFile}: ${err.message}`);
    process.exit(1);
}

function listOf(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.machines)) return data.machines;
    if (data && data.data && Array.isArray(data.data.machines)) return data.data.machines;
    return [];
}

const out = {};
for (const nodeId of NODE_IDS) {
    const key = typeof keys[nodeId] === 'string' ? keys[nodeId].trim() : '';
    if (key.length < 16) {
        console.log(`${nodeId}: (API key kosong/belum diisi)`);
        continue;
    }
    try {
        const res = await fetch(`${API_BASE}/v1/machines`, {
            headers: { 'X-API-Key': key, accept: 'application/json' },
            signal: AbortSignal.timeout(15000),
        });
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {}
        if (!res.ok) {
            const msg = String(data?.error?.message || data?.message || `HTTP ${res.status}`).slice(0, 160);
            console.log(`${nodeId}: gagal (${msg})`);
            continue;
        }
        const machines = listOf(data);
        console.log(`${nodeId}: ${machines.length} mesin`);
        for (const m of machines) {
            const id = String(m?.id || '');
            if (id) out[nodeId] = out[nodeId] || id;
            console.log(`  id=${id}  name=${String(m?.name || '').slice(0, 40)}  state=${String(m?.state || m?.status || '?')}`);
        }
        if (machines.length === 1 && machines[0]?.id) out[nodeId] = String(machines[0].id);
    } catch (err) {
        console.log(`${nodeId}: error jaringan (${String(err?.message || err).slice(0, 120)})`);
    }
}
console.log('\nUsulan isi machine_ids.json (sesuaikan bila satu akun punya >1 mesin):');
console.log(JSON.stringify(Object.fromEntries(NODE_IDS.map((id) => [id, out[id] || ''])), null, 2));
