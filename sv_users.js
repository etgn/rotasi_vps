// ===== sv_users.js — Daftar pengguna terdaftar (nomor HP + nickname) =====
// Membaca cache dashboard_users.json (tersanitasi dari node aktif / PostgreSQL)
// + mapping LID dari auth_info_baileys.
// Dipakai sv_realtime.js untuk kartu dashboard dan fallback teks.

import fs from 'fs';
import path from 'path';

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function normalizeOwnerNumber(value) {
    const clean = String(value || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (clean === '32878108913709') return '6283853162123';
    return clean;
}

export function createUsersProvider({
    authDir = process.env.SV_AUTH_DIR || '/root/bot_wa/auth_info_baileys',
    cachePath = path.join(process.env.SV_DATA_DIR || '/root/bot_wa/sv_runtime', 'dashboard_users.json'),
    ownerNumbers = ['6283853162123'],
    ttlMs = 5000,
} = {}) {
    const owners = [...new Set((ownerNumbers || []).map(normalizeOwnerNumber).filter(Boolean))];
    if (!owners.includes('6283853162123')) owners.unshift('6283853162123');

    let creds = null;
    try { creds = readJson(path.join(authDir, 'creds.json')); } catch {}
    const credsBotNumbers = [creds?.me?.id, creds?.me?.lid]
        .filter(Boolean)
        .map(normalizeOwnerNumber)
        .filter(Boolean);

    function resolveDisplayPhone(number) {
        const clean = normalizeOwnerNumber(number);
        if (!clean) return '—';
        if (owners.includes(clean) || clean === '6283853162123') return '6283853162123';
        const file = path.join(authDir, `lid-mapping-${clean}_reverse.json`);
        const val = readJson(file);
        const digits = String(val || '').replace(/[^0-9]/g, '');
        if (digits) return digits === '32878108913709' ? '6283853162123' : digits;
        return clean;
    }

    let cache = { ts: 0, users: [] };

    function load() {
        let rows = [];
        let botNumbers = credsBotNumbers;
        const cached = readJson(cachePath);
        if (cached && Array.isArray(cached.users)) {
            rows = cached.users;
            if (Array.isArray(cached.botNumbers)) {
                botNumbers = cached.botNumbers.map(normalizeOwnerNumber).filter(Boolean);
            }
        }
        const mapped = [];
        const seen = new Set();
        for (const row of rows) {
            const raw = String(row.number || '');
            const displayNumber = row.displayNumber ? normalizeOwnerNumber(row.displayNumber) : resolveDisplayPhone(raw);
            const isOwner = owners.includes(normalizeOwnerNumber(raw)) || displayNumber === '6283853162123';
            const isBot = !isOwner && (botNumbers.includes(normalizeOwnerNumber(raw)) || botNumbers.includes(displayNumber));
            const stored = String(row.name || '').trim();
            const push = String(row.pushName || '').trim();
            const fallbackName = isOwner ? 'Fiqi' : (isBot ? 'Bot WhatsApp' : '');
            const name = stored || push || fallbackName;
            const dedupeKey = `${displayNumber}|${isOwner ? 'owner' : isBot ? 'bot' : 'user'}`;
            if (seen.has(dedupeKey)) continue;
            if (isOwner && seen.has('owner')) continue;
            if (isOwner) seen.add('owner');
            seen.add(dedupeKey);
            mapped.push({
                number: displayNumber,
                rawNumber: raw,
                name,
                pushName: push,
                nickname: push || name || (isOwner ? 'Fiqi' : '—'),
                isOwner,
                isBot,
            });
        }
        const rank = (u) => (u.isOwner ? 0 : u.isBot ? 2 : 1);
        mapped.sort((a, b) => rank(a) - rank(b));
        return mapped;
    }

    function getUsers(force = false) {
        const now = Date.now();
        if (!force && now - cache.ts < ttlMs) return cache.users;
        cache = { ts: now, users: load() };
        return cache.users;
    }

    function close() {}

    return { getUsers, resolveDisplayPhone, close, owners };
}
