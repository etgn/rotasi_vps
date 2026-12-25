// ===== vps_status.js — Integrasi .sv dengan kartu Rich Response HTML =====
// .sv (khusus owner, chat pribadi) meminta kartu HTML + token dari
// sv_realtime.js (loopback), lalu mengirimnya lewat sock.relayMessage
// (Rich Response HTML). Bila pengiriman rich gagal, otomatis fallback ke
// ringkasan teks berisi tautan dashboard web yang dilindungi login owner.
// .btl / .batal / .cancel mencabut sesi kartu dan menutup WebSocket-nya.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendRichOrPlain } from './src/rich.js';
import { normalizeOwnerNumber } from './sv_users.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RUNTIME_DIR = process.env.SV_RUNTIME_DIR || path.join(MODULE_DIR, 'sv_runtime');
const LOCAL_BASE = (process.env.SV_LOCAL_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const INTERNAL_TOKEN_FILE = path.join(RUNTIME_DIR, 'internal_token');
const NODE_CONFIG_FILE = process.env.SV_NODE_CONFIG || path.join(MODULE_DIR, 'node_config.json');
const CARD_TIMEOUT_MS = Math.max(4000, Number(process.env.SV_CARD_TIMEOUT_MS) || 12000);
const REVOKE_TIMEOUT_MS = Math.max(1500, Number(process.env.SV_REVOKE_TIMEOUT_MS) || 5000);
const DEFAULT_OWNER = '6283853162123';

function readToken() {
    try { return fs.readFileSync(INTERNAL_TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

function readNodeConfig() {
    try {
        const raw = JSON.parse(fs.readFileSync(NODE_CONFIG_FILE, 'utf8'));
        const nodeId = String(raw?.nodeId || '').trim();
        const nodeToken = String(raw?.nodeToken || '').trim();
        const tunnelUrl = String(raw?.tunnelUrl || '').trim().replace(/\/+$/, '');
        if (!nodeId || !nodeToken || !/^https:\/\/[a-z0-9.-]+/i.test(tunnelUrl)) return null;
        return { nodeId, nodeToken, tunnelUrl };
    } catch {
        return null;
    }
}

function readDashboardUrl() {
    const cfg = readNodeConfig();
    if (cfg) return cfg.tunnelUrl;
    try {
        const url = fs.readFileSync(path.join(RUNTIME_DIR, 'tunnel_url'), 'utf8').trim().replace(/\/+$/, '');
        return /^https:\/\/[a-z0-9.-]+/i.test(url) ? url : '';
    } catch {
        return '';
    }
}

function log(...args) {
    console.log(new Date().toISOString(), '[.sv]', ...args);
}

async function postInternal(pathname, body, timeoutMs) {
    const nodeCfg = readNodeConfig();
    const token = nodeCfg ? nodeCfg.nodeToken : readToken();
    const base = nodeCfg ? nodeCfg.tunnelUrl : LOCAL_BASE;
    if (!token) throw new Error('Token internal belum tersedia. Layanan realtime belum siap.');
    const headers = {
        'content-type': 'application/json',
        'x-sv-internal': token,
    };
    if (nodeCfg) headers['x-sv-node'] = nodeCfg.nodeId;
    let res;
    try {
        res = await fetch(`${base}${pathname}`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body || {}),
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        const msg = err?.name === 'TimeoutError' || err?.name === 'AbortError'
            ? 'Layanan realtime timeout.'
            : 'Layanan realtime belum bisa dihubungi.';
        throw new Error(msg);
    }
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (!data || typeof data !== 'object') throw new Error('Respons layanan realtime tidak valid.');
    return data;
}

function buildErrorText(reason) {
    const base = readDashboardUrl();
    const lines = [`⚠️ Status VPS real-time belum bisa ditampilkan: ${reason}`];
    if (base) {
        lines.push(`🌐 Dashboard web (login owner): ${base}/login`);
    } else {
        lines.push('ℹ️ Tunnel HTTPS belum siap. Coba .sv lagi beberapa detik lagi.');
    }
    return lines.join('\n');
}

export function createVpsStatusService({ db, ownerNumbers = [] } = {}) {
    void db;
    const owners = new Set((ownerNumbers || []).map(normalizeOwnerNumber).filter(Boolean));
    owners.add(DEFAULT_OWNER);

    let generation = 0; // menaikkan nilai membatalkan pengiriman kartu yang masih in-flight
    let inFlight = 0;
    let cardIssued = false;

    function isOwner(senderNum) {
        return owners.has(normalizeOwnerNumber(senderNum));
    }

    function isPrivateChat(chatId) {
        return !!chatId && !String(chatId).toLowerCase().endsWith('@g.us');
    }

    /**
     * .btl / .batal / .cancel — hanya owner yang boleh mencabut sesi kartu.
     * @returns {Promise<boolean>} true jika ada kartu/proses .sv yang dibatalkan.
     */
    async function stopVpsDashboard(senderNum, chatId = '') {
        void chatId;
        if (!isOwner(senderNum)) return false;
        const hadPending = inFlight > 0;
        const hadIssued = cardIssued;
        generation += 1; // batalkan .sv yang belum selesai dikirim
        cardIssued = false;
        try {
            const data = await postInternal('/internal/revoke', {}, REVOKE_TIMEOUT_MS);
            const existed = data.existed === true || Number(data.revoked || 0) > 0;
            if (existed) log('sesi kartu dicabut via .btl');
            return existed || hadPending || hadIssued;
        } catch (err) {
            // Kalau layanan realtime mati, sesi in-memory-nya juga hilang; kartu tidak bisa live lagi.
            log('revoke gagal:', err?.message || err);
            return hadPending || hadIssued;
        }
    }

    /**
     * .sv — owner di chat pribadi saja. Mengembalikan hasil pengiriman
     * { mode: 'rich' | 'text' | 'error' | 'skipped', ... }.
     */
    async function startVpsDashboard({ sock, msg, chatId, senderNum, isOwnerGroup = false }) {
        if (!sock || !msg || !chatId || !senderNum) throw new Error('Konteks pesan .sv tidak lengkap.');
        if (!isOwner(senderNum) || (!isPrivateChat(chatId) && !isOwnerGroup)) {
            // Penjaga berlapis: jangan pernah mengirim data VPS ke grup non-owner/non-owner-group.
            return { mode: 'skipped', reason: 'not-owner-or-not-private' };
        }

        const myGeneration = ++generation;
        inFlight += 1;
        try {
            try { await sock.sendPresenceUpdate?.('composing', chatId); } catch {}

            const card = await postInternal('/internal/card', {}, CARD_TIMEOUT_MS);

            // .sv yang lebih baru atau .btl sudah membatalkan pengiriman ini.
            if (myGeneration !== generation) {
                log('pengiriman kartu lama dibatalkan (superseded/revoked)');
                return { mode: 'skipped', reason: 'superseded' };
            }
            if (!card.ok || typeof card.html !== 'string' || !card.html.trim() || typeof card.label !== 'string') {
                throw new Error('Data kartu dari layanan realtime tidak lengkap.');
            }

            let hostname = '';
            try { hostname = new URL(card.url).hostname.toLowerCase(); } catch {}
            const opts = {
                title: 'Status VPS Real-time',
                label: card.label,
                fallbackText: card.label,
                html: card.html,
                url: card.url || '',
                trustedSources: hostname ? [hostname] : [],
            };

            const result = await sendRichOrPlain(sock, chatId, opts);
            if (myGeneration !== generation) {
                // Sudah di-revoke/diganti saat pengiriman berlangsung.
                log('kartu selesai dikirim setelah status berubah; hasil:', result.mode);
            } else {
                cardIssued = true;
            }
            if (result.mode === 'rich') {
                log(`kartu Rich HTML terkirim (${result.wireBytes} byte wire, id ${result.messageId || '—'})`);
            } else {
                log('Rich HTML gagal, fallback teks terkirim:', result.error || 'tanpa alasan');
            }
            return result;
        } catch (err) {
            const reason = err?.message || String(err);
            console.error('❌ [.sv] gagal menampilkan kartu:', reason);
            if (myGeneration === generation) {
                try {
                    await sock.sendMessage(chatId, { text: buildErrorText(reason) });
                } catch (sendErr) {
                    console.error('❌ [.sv] gagal mengirim pesan error:', sendErr?.message || sendErr);
                }
            }
            return { mode: 'error', error: reason };
        } finally {
            inFlight = Math.max(0, inFlight - 1);
        }
    }

    return {
        startVpsDashboard,
        stopVpsDashboard,
        // untuk pengujian lokal
        _internal: { isOwner, isPrivateChat, buildErrorText, readDashboardUrl },
    };
}

export default { createVpsStatusService };
