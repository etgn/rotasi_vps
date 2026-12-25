#!/usr/bin/env node
// ===== pair-whatsapp.mjs — Pairing WhatsApp (kode pairing) untuk seed vault =====
// Dijalankan di vps-bot SETELAH install-vps-bot.sh (node_modules sudah ada):
//   cd /root/bot_wa && node scripts/pair-whatsapp.mjs --dir /root/seed_bot
// atau dengan nomor langsung:
//   node scripts/pair-whatsapp.mjs --dir /root/seed_bot --phone 62812xxxxxxx
//
// Skrip ini hanya membuat auth_info_baileys/creds.json (mode 600) di direktori
// seed. Tidak menjalankan bot, tidak menghubungi database, dan tidak menulis
// nomor/kode ke file log. Kode pairing hanya dicetak ke terminal.
// Setelah berhasil, jalankan: bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot
//
// Opsi: --dir DIR (default /root/seed_bot), --phone 62xxxxxxxxxx, --timeout-detik N (default 300)

import fs from 'fs';
import path from 'path';
import readline from 'readline/promises';

function parseArgs(argv) {
    const out = { dir: '/root/seed_bot', phone: '', timeoutSec: 300 };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dir' && argv[i + 1]) out.dir = argv[++i];
        else if (a === '--phone' && argv[i + 1]) out.phone = argv[++i];
        else if (a === '--timeout-detik' && argv[i + 1]) out.timeoutSec = Number(argv[++i]) || 300;
        else if (a === '-h' || a === '--help') {
            console.log('Pemakaian: node scripts/pair-whatsapp.mjs [--dir /root/seed_bot] [--phone 62xxxxxxxxxx] [--timeout-detik 300]');
            process.exit(0);
        } else {
            console.error(`Argumen tidak dikenal: ${a}`);
            process.exit(2);
        }
    }
    return out;
}

function cleanPhone(raw) {
    return String(raw || '').replace(/[^0-9]/g, '');
}

const args = parseArgs(process.argv.slice(2));
const baseDir = path.resolve(args.dir);
let phone = cleanPhone(args.phone);
if (!phone) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
        phone = cleanPhone(await rl.question('Masukkan nomor WhatsApp bot (62...): '));
    } finally {
        rl.close();
    }
}
if (!/^62[0-9]{8,14}$/.test(phone)) {
    console.error('Nomor tidak valid. Gunakan format internasional 62xxxxxxxxxx (hanya angka).');
    process.exit(1);
}

const { makeWASocket, useMultiFileAuthState } = await import('@whiskeysockets/baileys');
const { default: pino } = await import('pino');

fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
try { fs.chmodSync(baseDir, 0o700); } catch {}
const authDir = path.join(baseDir, 'auth_info_baileys');

const { state, saveCreds } = await useMultiFileAuthState(authDir);
if (state.creds?.registered) {
    console.log(`Auth sudah terdaftar di ${authDir}; tidak perlu pairing ulang.`);
    console.log('Lanjutkan: bash /root/bot_wa/scripts/seed-vault.sh ' + baseDir);
    process.exit(0);
}

const logger = pino({ level: 'silent' });
let sock = null;
let finished = false;
let registered = false;
let mainTimer = null;
let pairTimer = null;

async function finish(code, message) {
    if (finished) return;
    finished = true;
    if (mainTimer) clearTimeout(mainTimer);
    if (pairTimer) clearTimeout(pairTimer);
    try { await saveCreds(); } catch {}
    try { sock?.end?.(new Error('pairing selesai')); } catch {}
    if (message) (code === 0 ? console.log : console.error)(message);
    setTimeout(() => process.exit(code), 250);
}

try {
    sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        logger,
    });
} catch (err) {
    console.error('Gagal membuat socket WhatsApp:', String(err?.message || err).slice(0, 200));
    process.exit(1);
}

sock.ev.on('creds.update', () => {
    saveCreds().catch(() => {});
    if (state.creds?.registered && !registered) {
        registered = true;
        console.log('\n✅ Perangkat berhasil ditautkan; kredensial sedang disimpan ...');
        setTimeout(() => finish(0, `Selesai. Auth tersimpan di ${authDir}`), 1500);
    }
});

sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect } = update || {};
    if (connection === 'open') {
        finish(0, registered
            ? `Selesai. Auth tersimpan di ${authDir}`
            : 'Terhubung, tetapi sesi sudah terdaftar sebelumnya.');
    } else if (connection === 'close') {
        const status = lastDisconnect?.error?.output?.statusCode
            || lastDisconnect?.error?.statusCode
            || '-';
        const msg = String(lastDisconnect?.error?.message || '').slice(0, 160);
        if (registered) {
            finish(0, `Selesai. Auth tersimpan di ${authDir} (koneksi ditutup untuk restart, status ${status}).`);
        } else {
            finish(1, `Koneksi tertutup sebelum pairing selesai (status ${status}${msg ? ': ' + msg : ''}). Jalankan ulang skrip.`);
        }
    }
});

mainTimer = setTimeout(() => {
    finish(1, `Timeout ${args.timeoutSec} detik: pairing tidak selesai. Jalankan ulang skrip.`);
}, Math.max(30, args.timeoutSec) * 1000);

// Tunggu koneksi WebSocket WhatsApp siap sebelum meminta kode pairing.
pairTimer = setTimeout(async () => {
    if (finished || registered) return;
    try {
        const code = await sock.requestPairingCode(phone);
        const pretty = String(code || '').match(/.{1,4}/g)?.join('-') || String(code || '');
        console.log(`\n🔑 KODE PAIRING: ${pretty}`);
        console.log('Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon,');
        console.log('lalu masukkan kode di atas. Jangan tutup terminal ini sampai muncul pesan selesai.');
    } catch (err) {
        finish(1, 'Gagal meminta kode pairing: ' + String(err?.message || err).slice(0, 200));
    }
}, 3500);
