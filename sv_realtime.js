#!/usr/bin/env node
// ===== sv_realtime.js — Server realtime status VPS (.sv) =====
// - HTTP lokal 127.0.0.1:8787 di belakang Cloudflare Tunnel (HTTPS/WSS valid).
// - Menerima push agent read-only dari vps-bot & 4 Instabox (Bearer agent token).
// - Broadcast snapshot tiap 1 detik via WebSocket (/ws) dengan token akses
//   berumur pendek (5 menit) + refresh token kartu (12 jam).
// - Fallback fetch 2 detik: GET /api/metrics (Bearer access token / cookie).
// - Dashboard web login-protected: /login, /dashboard, /auth?ticket=... (tiket 10 menit).
// - Endpoint /internal/* dilindungi secret internal (hanya dipanggil bot/tunnel lokal).

import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { createUsersProvider, normalizeOwnerNumber } from './sv_users.js';

const BASE_DIR = process.env.SV_BASE_DIR || path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.SV_DATA_DIR || path.join(BASE_DIR, 'sv_runtime');
const DB_PATH = process.env.SV_DB_PATH || path.join(BASE_DIR, 'bot.db');
const AUTH_DIR = process.env.SV_AUTH_DIR || path.join(BASE_DIR, 'auth_info_baileys');
const TEMPLATE_FILE = process.env.SV_TEMPLATE || path.join(BASE_DIR, 'sv_dashboard.html');
const HOST = process.env.SV_HOST || '127.0.0.1';
const PORT = Number(process.env.SV_PORT || 8787);
const PUBLIC_URL_OVERRIDE = (process.env.SV_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const OWNER_NUMBERS = (process.env.OWNER_NUMBER || '6283853162123').split(',').map(normalizeOwnerNumber).filter(Boolean);
if (!OWNER_NUMBERS.includes('6283853162123')) OWNER_NUMBERS.unshift('6283853162123');

const DEFAULT_AGENT_IDS = ['vps-bot', 'vps-insta', 'vps-insta-2', 'vps-insta-3', 'vps-insta-4'];
const AGENT_IDS = (() => {
    const raw = String(process.env.SV_AGENT_IDS || process.env.SV_NODE_IDS || '').split(',').map((v) => v.trim()).filter(Boolean);
    const list = raw.length ? raw : DEFAULT_AGENT_IDS;
    return [...new Set(list)];
})();
const CONTROL_AGENT_ID = String(process.env.SV_CONTROL_AGENT_ID || 'vps-bot').trim() || 'vps-bot';
const INSTA_IDS = AGENT_IDS.filter((id) => id !== CONTROL_AGENT_ID);
const POOL_STATUSES = ['AKTIF', 'STANDBY', 'COOLDOWN', 'OFFLINE'];
const AGENT_ONLINE_MS = 4500;
const ACCESS_TTL_SEC = 300; // token akses pendek: 5 menit
const REFRESH_TTL_SEC = 12 * 60 * 60; // refresh kartu: 12 jam
const SESSION_TTL_SEC = 12 * 60 * 60; // cookie login dashboard: 12 jam
const LOGIN_TICKET_TTL_SEC = 10 * 60; // link auto-login dari kartu: 10 menit
const MAX_BODY = 512 * 1024;
const CARD_WAIT_MS = Math.max(0, Number(process.env.SV_CARD_WAIT_MS ?? 2500));

const TOKEN_FILE = path.join(DATA_DIR, 'internal_token');
const AGENT_TOKEN_FILE = path.join(DATA_DIR, 'agent_token');
const SECRET_FILE = path.join(DATA_DIR, 'token_secret');
const PASSWORD_FILE = path.join(DATA_DIR, 'owner_password');
const TUNNEL_URL_FILE = path.join(DATA_DIR, 'tunnel_url');
const LOCAL_AGENT_CONFIG_FILE = path.join(DATA_DIR, 'agent_config.json');
const POOL_STATE_FILE = path.join(DATA_DIR, 'insta_pool_state.json');
const NODE_TOKENS_FILE = path.join(DATA_DIR, 'node_tokens.json');
const BOT_LEASE_FILE = path.join(DATA_DIR, 'bot_lease.json');
const BOT_HEARTBEAT_FILE = path.join(DATA_DIR, 'bot_heartbeat.json');
const SNAPSHOT_INBOX_DIR = path.join(DATA_DIR, 'snapshot_inbox');
const SNAPSHOT_OUTBOX_DIR = path.join(DATA_DIR, 'snapshot_outbox');
const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_MAGIC = Buffer.from('SVSNAP1');

function log(...args) {
    console.log(new Date().toISOString(), '[sv-realtime]', ...args);
}

function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('hex');
}

function ensureFile(file, valueFactory) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(DATA_DIR, 0o700); } catch {}
    if (!fs.existsSync(file)) {
        const tmp = `${file}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, valueFactory() + '\n', { mode: 0o600 });
        fs.renameSync(tmp, file);
    }
    try { fs.chmodSync(file, 0o600); } catch {}
    return fs.readFileSync(file, 'utf8').trim();
}

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(DATA_DIR, 0o700); } catch {}
for (const dir of [SNAPSHOT_INBOX_DIR, SNAPSHOT_OUTBOX_DIR]) {
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700); } catch {}
}
const INTERNAL_TOKEN = ensureFile(TOKEN_FILE, () => randomToken(32));
const AGENT_TOKEN = ensureFile(AGENT_TOKEN_FILE, () => randomToken(32));
const TOKEN_SECRET = ensureFile(SECRET_FILE, () => randomToken(48));
const OWNER_PASSWORD = ensureFile(PASSWORD_FILE, () => crypto.randomBytes(18).toString('base64url'));


// ---------- Token per node Instabox (untuk heartbeat lease & .sv remote) ----------
let nodeTokensCache = { mtimeMs: -1, tokens: {} };

function readNodeTokensFromDisk() {
    try {
        const st = fs.statSync(NODE_TOKENS_FILE);
        if (st.mtimeMs !== nodeTokensCache.mtimeMs) {
            const raw = JSON.parse(fs.readFileSync(NODE_TOKENS_FILE, 'utf8'));
            const tokens = {};
            for (const id of INSTA_IDS) {
                const val = typeof raw?.[id] === 'string' ? raw[id].trim() : '';
                if (val.length >= 16) tokens[id] = val;
            }
            nodeTokensCache = { mtimeMs: st.mtimeMs, tokens };
        }
        return nodeTokensCache.tokens;
    } catch {
        nodeTokensCache = { mtimeMs: -1, tokens: {} };
        return {};
    }
}

function ensureNodeTokens() {
    let raw = {};
    try {
        const parsed = JSON.parse(fs.readFileSync(NODE_TOKENS_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = { ...parsed };
    } catch {}
    let changed = false;
    for (const id of INSTA_IDS) {
        if (typeof raw[id] !== 'string' || raw[id].trim().length < 16) {
            raw[id] = randomToken(32);
            changed = true;
        }
    }
    if (changed || !fs.existsSync(NODE_TOKENS_FILE)) {
        const tmp = `${NODE_TOKENS_FILE}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch {}
        fs.renameSync(tmp, NODE_TOKENS_FILE);
    }
    try { fs.chmodSync(NODE_TOKENS_FILE, 0o600); } catch {}
    nodeTokensCache = { mtimeMs: -1, tokens: {} };
    return raw;
}

ensureNodeTokens();

// ---------- Lease & heartbeat bot aktif (ditulis supervisor / heartbeat node) ----------
let leaseCache = { mtimeMs: -1, data: null };

function readBotLease() {
    try {
        const st = fs.statSync(BOT_LEASE_FILE);
        if (st.mtimeMs !== leaseCache.mtimeMs) {
            const raw = JSON.parse(fs.readFileSync(BOT_LEASE_FILE, 'utf8'));
            leaseCache = {
                mtimeMs: st.mtimeMs,
                data: {
                    activeId: typeof raw?.activeId === 'string' && INSTA_IDS.includes(raw.activeId) ? raw.activeId : null,
                    leaseId: typeof raw?.leaseId === 'string' ? raw.leaseId : '',
                    epoch: Number(raw?.epoch) || 0,
                    issuedAt: Number(raw?.issuedAt) || 0,
                    updatedAt: Number(raw?.updatedAt) || 0,
                },
            };
        }
        return leaseCache.data;
    } catch {
        leaseCache = { mtimeMs: -1, data: null };
        return null;
    }
}

function writeBotHeartbeat(nodeId, entry) {
    let doc = { version: 1, updatedAt: 0, nodes: {} };
    try {
        const parsed = JSON.parse(fs.readFileSync(BOT_HEARTBEAT_FILE, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.nodes && typeof parsed.nodes === 'object') {
            doc = { version: 1, updatedAt: Number(parsed.updatedAt) || 0, nodes: { ...parsed.nodes } };
        }
    } catch {}
    doc.version = 1;
    doc.updatedAt = entry.lastSeenAt;
    doc.nodes[nodeId] = entry;
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const tmp = `${BOT_HEARTBEAT_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, BOT_HEARTBEAT_FILE);
}

// Config agent lokal vps-bot (selalu diperbarui agar port/endpoint sesuai).
try {
    const localCfg = {
        agentId: CONTROL_AGENT_ID,
        endpoint: `http://127.0.0.1:${PORT}/internal/agent`,
        tokenFile: AGENT_TOKEN_FILE,
        fastIntervalMs: 1000,
        slowIntervalMs: 5000,
        speedIntervalMs: 300000,
        speedEnabled: true,
        postTimeoutMs: 6000,
    };
    const tmp = `${LOCAL_AGENT_CONFIG_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(localCfg, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, LOCAL_AGENT_CONFIG_FILE);
} catch (err) {
    log('gagal menulis agent_config.json lokal:', err?.message || err);
}

function validTunnelUrl(value) {
    return /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,60}[a-z0-9])?\.trycloudflare\.com$/i.test(String(value || ''));
}

let tunnelUrl = '';
if (PUBLIC_URL_OVERRIDE && /^https?:\/\//i.test(PUBLIC_URL_OVERRIDE)) {
    tunnelUrl = PUBLIC_URL_OVERRIDE;
} else {
    try {
        const stored = fs.readFileSync(TUNNEL_URL_FILE, 'utf8').trim();
        if (validTunnelUrl(stored)) tunnelUrl = stored;
    } catch {}
}

let templateHtml = fs.readFileSync(TEMPLATE_FILE, 'utf8');
let templateMtime = fs.statSync(TEMPLATE_FILE).mtimeMs;

const usersProvider = createUsersProvider({
    authDir: AUTH_DIR,
    cachePath: path.join(DATA_DIR, 'dashboard_users.json'),
    ownerNumbers: OWNER_NUMBERS,
});

// ---------- State pool Instabox (dibaca dari file state insta_pool.js) ----------

let poolStateCache = { mtimeMs: 0, data: null };

function sanitizePool(raw) {
    if (!raw || typeof raw !== 'object' || !raw.nodes || typeof raw.nodes !== 'object') return null;
    const nodes = {};
    for (const id of INSTA_IDS) {
        const n = raw.nodes[id];
        if (!n || !POOL_STATUSES.includes(n.status)) continue;
        nodes[id] = {
            status: n.status,
            hostname: typeof n.hostname === 'string' ? n.hostname : '',
            cooldownUntil: Number(n.cooldownUntil) || 0,
            lastCheckedAt: Number(n.lastCheckedAt) || 0,
            lastOnlineAt: Number(n.lastOnlineAt) || 0,
            workerReady: n.workerReady !== false,
            lastError: typeof n.lastError === 'string' ? n.lastError.slice(0, 160) : '',
        };
    }
    const lastHandover = raw.lastHandover && typeof raw.lastHandover === 'object' ? raw.lastHandover : null;
    return {
        activeId: typeof raw.activeId === 'string' && INSTA_IDS.includes(raw.activeId) ? raw.activeId : null,
        shiftStartedAt: Number(raw.shiftStartedAt) || 0,
        shiftEndsAt: Number(raw.shiftEndsAt) || 0,
        updatedAt: Number(raw.updatedAt) || 0,
        drainingId: raw.draining?.id && INSTA_IDS.includes(raw.draining.id) ? raw.draining.id : null,
        lastHandover: lastHandover ? {
            from: typeof lastHandover.from === 'string' ? lastHandover.from : null,
            to: typeof lastHandover.to === 'string' ? lastHandover.to : null,
            at: Number(lastHandover.at) || 0,
            mode: typeof lastHandover.mode === 'string' ? lastHandover.mode : '',
        } : null,
        syncRevision: typeof raw.sync?.revision === 'string' ? raw.sync.revision : '',
        syncLastPullAt: Number(raw.sync?.lastPullAt) || 0,
        syncError: typeof raw.sync?.lastError === 'string' ? raw.sync.lastError.slice(0, 160) : '',
        shiftMs: Number(raw.config?.shiftMs) || 0,
        overlapMs: Number(raw.config?.overlapMs) || 0,
        nodes,
    };
}

function readPoolState() {
    try {
        const st = fs.statSync(POOL_STATE_FILE);
        if (st.mtimeMs !== poolStateCache.mtimeMs) {
            const parsed = sanitizePool(JSON.parse(fs.readFileSync(POOL_STATE_FILE, 'utf8')));
            poolStateCache = { mtimeMs: st.mtimeMs, data: parsed };
        }
        return poolStateCache.data;
    } catch {
        poolStateCache = { mtimeMs: 0, data: null };
        return null;
    }
}

// ---------- State agent ----------

const agentState = {};
for (const id of AGENT_IDS) {
    agentState[id] = { id, lastSeen: 0, lastFastAt: 0, lastSlowAt: 0, fast: null, slow: null };
}

const sessions = new Map(); // id -> { createdAt, expiresAt, revoked }
let cardEpoch = 0; // dinaikkan tiap reset/revoke; tiket login lama ikut tidak berlaku
const loginAttempts = new Map(); // ip -> { count, resetAt }

// ---------- Util ----------

function b64url(input) {
    return Buffer.from(input).toString('base64url');
}

function hmacText(body) {
    return crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
}

function signToken(scope, sub, ttlSec, extra = {}) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        s: scope,
        sub: String(sub),
        iat: now,
        exp: now + ttlSec,
        jti: crypto.randomBytes(12).toString('hex'),
        ...extra,
    };
    const body = b64url(JSON.stringify(payload));
    return { token: `v1.${body}.${hmacText(body)}`, payload };
}

function verifySignedToken(token, expectedScope) {
    if (typeof token !== 'string' || token.length > 2048) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'v1') return null;
    const [, body, sig] = parts;
    const expected = hmacText(body);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    if (!payload || typeof payload !== 'object') return null;
    if (expectedScope && payload.s !== expectedScope) return null;
    if (!Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
}

function safeEqualText(a, b) {
    const ba = Buffer.from(String(a || ''));
    const bb = Buffer.from(String(b || ''));
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function checkInternal(req) {
    return safeEqualText(req.headers['x-sv-internal'] || '', INTERNAL_TOKEN);
}

function checkAgentAuth(req) {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return false;
    return safeEqualText(auth.slice(7).trim(), AGENT_TOKEN);
}

function checkNodeAuth(req, expectedNodeId = '') {
    const nodeId = String(req.headers['x-sv-node'] || expectedNodeId || '').trim();
    if (!INSTA_IDS.includes(nodeId)) return null;
    if (expectedNodeId && nodeId !== expectedNodeId) return null;
    const token = readNodeTokensFromDisk()[nodeId];
    if (!token) return null;
    if (!safeEqualText(req.headers['x-sv-internal'] || '', token)) return null;
    return nodeId;
}

function parseCookies(req) {
    const out = {};
    const raw = String(req.headers.cookie || '');
    for (const part of raw.split(';')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k) {
            try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
        }
    }
    return out;
}

function isHttpsRequest(req) {
    const xf = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (xf === 'https') return true;
    const host = String(req.headers.host || '').toLowerCase();
    return !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
}

function makeSessionCookie(req) {
    const { token } = signToken('session', 'owner', SESSION_TTL_SEC);
    const secure = isHttpsRequest(req) ? '; Secure' : '';
    return `sv_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure}`;
}

function clearSessionCookie(req) {
    const secure = isHttpsRequest(req) ? '; Secure' : '';
    return `sv_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function getSessionPayload(req) {
    const cookies = parseCookies(req);
    const payload = verifySignedToken(cookies.sv_session || '', 'session');
    if (!payload || payload.sub !== 'owner') return null;
    return payload;
}

function getClientIp(req) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return xff || req.socket?.remoteAddress || 'unknown';
}

function verifyAccessToken(token) {
    const payload = verifySignedToken(token, null);
    if (!payload) return null;
    if (payload.s === 'access') {
        const sess = sessions.get(payload.sub);
        if (!sess || sess.revoked || sess.expiresAt <= Date.now()) return null;
        return { scope: 'card', sub: payload.sub, exp: payload.exp, payload };
    }
    if (payload.s === 'web') {
        return { scope: 'web', sub: 'web', exp: payload.exp, payload };
    }
    return null;
}

function issueRefreshToken(sessionId) {
    const { token, payload } = signToken('refresh', sessionId, REFRESH_TTL_SEC);
    return { token, exp: payload.exp };
}

function revokeAllCardSessions() {
    cardEpoch += 1;
    let revoked = 0;
    for (const sess of sessions.values()) {
        if (!sess.revoked) {
            sess.revoked = true;
            revoked += 1;
        }
    }
    for (const ws of wss.clients) {
        if (ws._scope === 'card') {
            try { ws.close(4001, 'revoked'); } catch {}
        }
    }
    return revoked;
}

function closeCardSocketsForSession(sessionId, code, reason) {
    for (const ws of wss.clients) {
        if (ws._scope === 'card' && ws._sessionId === sessionId) {
            try { ws.close(code, reason); } catch {}
        }
    }
}

// ---------- Format teks fallback ----------

function fmtPct(n) {
    return n == null || !Number.isFinite(Number(n)) ? '—' : `${Number(n).toFixed(1)}%`;
}
function fmtMbps(n) {
    return n == null || !Number.isFinite(Number(n)) ? '—' : `${Number(n).toFixed(2)} Mbps`;
}
function fmtRate(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const v = Number(n);
    return v < 1 ? `${Math.round(v * 1000)} Kbps` : `${v.toFixed(2)} Mbps`;
}
function fmtBytes(n) {
    if (n == null || !Number.isFinite(Number(n))) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = Number(n);
    let i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
function fmtUptime(sec) {
    if (sec == null || !Number.isFinite(Number(sec))) return '—';
    let s = Math.max(0, Math.round(Number(sec)));
    const d = Math.floor(s / 86400); s %= 86400;
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60);
    if (d > 0) return `${d}h ${h}j`;
    if (h > 0) return `${h}j ${m}m`;
    return `${m}m ${s}s`;
}
function fmtWibTime(ts) {
    if (!ts) return '—';
    try {
        return new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        }).format(new Date(ts)) + ' WIB';
    } catch {
        const d = new Date(Number(ts) + 7 * 3600 * 1000);
        const p = (n) => String(n).padStart(2, '0');
        return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} WIB`;
    }
}

function summarizeServices(services) {
    if (!services) return '—';
    const parts = [];
    const sys = Array.isArray(services.system) ? services.system : [];
    if (sys.length) parts.push(`${services.init || 'init'}: ${sys.slice(0, 6).join(', ')}${sys.length > 6 ? ` +${sys.length - 6}` : ''}`);
    const docker = services.docker;
    if (docker?.items?.length) parts.push(`docker: ${docker.items.slice(0, 3).map((d) => d.name).join(', ')}${docker.items.length > 3 ? ` +${docker.items.length - 3}` : ''}`);
    else if (docker?.available) parts.push('docker: 0');
    const pm2 = services.pm2;
    if (pm2?.items?.length) parts.push(`pm2: ${pm2.items.slice(0, 3).map((p) => p.name).join(', ')}`);
    else if (pm2?.available) parts.push('pm2: 0');
    return parts.length ? parts.join(' · ') : '—';
}

const POOL_ICON = { AKTIF: '🟢', STANDBY: '🔵', COOLDOWN: '🟡', OFFLINE: '🔴' };

function poolStatusOf(vps) {
    return vps?.pool?.status || (vps?.online ? 'AKTIF' : 'OFFLINE');
}

function labelForVps(vps) {
    if (!vps) return '⚪ (tidak ada data)';
    const f = vps.fast;
    const s = vps.slow;
    const status = poolStatusOf(vps);
    const marker = POOL_ICON[status] || (vps.online ? '🟢' : '🔴');
    let statusText = status;
    if (status === 'COOLDOWN' && vps.pool?.cooldownUntil) {
        statusText += ` sampai ${fmtWibTime(vps.pool.cooldownUntil)}`;
    }
    if (!vps.online) {
        statusText += ` · data terakhir ${vps.lastSeen ? fmtWibTime(vps.lastSeen) : 'belum ada'}`;
    }
    if (!f) {
        return `${marker} ${vps.id} — ${statusText} · belum ada data metrik`;
    }
    const disk = s?.disks?.[0]?.pct;
    const speed = f.speed;
    const procs = (s?.processes || []).slice(0, 3).map((p) => `${p.name} ${fmtPct(p.cpu)}`).join(', ');
    return [
        `${marker} ${vps.id} — ${statusText}`,
        `   CPU ${fmtPct(f.cpuPct)} · RAM ${fmtPct(f.mem?.pct)} (${fmtBytes(f.mem?.used)}/${fmtBytes(f.mem?.total)}) · Disk ${fmtPct(disk)} · Uptime ${fmtUptime(f.uptimeSec)}`,
        `   Speedtest ↓ ${fmtMbps(speed?.dl)} ↑ ${fmtMbps(speed?.ul)} · Trafik ↓ ${fmtRate(f.net?.rxRateMbps)} ↑ ${fmtRate(f.net?.txRateMbps)} · Bandwidth ↓ ${fmtBytes(f.net?.rx)} ↑ ${fmtBytes(f.net?.tx)}`,
        `   Layanan: ${summarizeServices(s?.services)}${procs ? ` · Proses: ${procs}` : ''}`,
    ].join('\n');
}

function buildLabel(snapshot, { autoLoginUrl, dashboardUrl }) {
    const users = snapshot.users || [];
    const userText = users.length
        ? users.map((u) => `${u.number} (${u.nickname || u.name || '—'}${u.isOwner ? ', OWNER' : u.isBot ? ', BOT' : ''})`).join('; ')
        : 'belum ada';
    const poolLine = snapshot.pool
        ? `🔁 Pool Instabox: AKTIF ${snapshot.pool.activeId || '—'}${snapshot.pool.shiftEndsAt ? ` · shift berakhir ${fmtWibTime(snapshot.pool.shiftEndsAt)}` : ''}`
        : '🔁 Pool Instabox: belum ada data pool';
    return [
        `🖥️ Status VPS · ${fmtWibTime(snapshot.ts)}`,
        ...AGENT_IDS.map((id) => labelForVps(snapshot.vps[id])),
        poolLine,
        `👥 Pengguna (${users.length}): ${userText}`,
        `🌐 Dashboard web real-time (login): ${autoLoginUrl}`,
        `🔐 Login manual: ${dashboardUrl}`,
    ].join('\n');
}

// ---------- Snapshot ----------

function buildSnapshot(now = Date.now()) {
    const vps = {};
    const pool = readPoolState();
    for (const id of AGENT_IDS) {
        const st = agentState[id];
        const online = st.lastSeen > 0 && now - st.lastSeen <= AGENT_ONLINE_MS;
        let poolInfo;
        if (id === CONTROL_AGENT_ID) {
            poolInfo = {
                status: online ? 'AKTIF' : 'OFFLINE',
                cooldownUntil: 0,
                activeId: pool?.activeId || null,
                shiftEndsAt: pool?.shiftEndsAt || 0,
                overlapMs: pool?.overlapMs || 0,
            };
        } else {
            const node = pool?.nodes?.[id];
            if (node) {
                poolInfo = {
                    status: node.status,
                    cooldownUntil: node.cooldownUntil || 0,
                    hostname: node.hostname || '',
                    workerReady: node.workerReady !== false,
                    lastCheckedAt: node.lastCheckedAt || 0,
                    activeId: pool.activeId,
                    shiftEndsAt: pool.shiftEndsAt,
                    overlapMs: pool.overlapMs,
                    draining: pool.drainingId === id,
                };
            } else {
                poolInfo = {
                    status: online ? 'STANDBY' : 'OFFLINE',
                    cooldownUntil: 0,
                    activeId: null,
                    shiftEndsAt: 0,
                    overlapMs: 0,
                    fallback: true,
                };
            }
        }
        vps[id] = {
            id,
            online,
            lastSeen: st.lastSeen || 0,
            lastFastAt: st.lastFastAt || 0,
            lastSlowAt: st.lastSlowAt || 0,
            fast: st.fast || null,
            slow: st.slow || null,
            pool: poolInfo,
        };
    }
    return {
        type: 'snapshot',
        ts: now,
        vps,
        pool: pool ? {
            activeId: pool.activeId,
            shiftStartedAt: pool.shiftStartedAt,
            shiftEndsAt: pool.shiftEndsAt,
            updatedAt: pool.updatedAt,
            drainingId: pool.drainingId,
            lastHandover: pool.lastHandover,
            syncRevision: pool.syncRevision,
            syncLastPullAt: pool.syncLastPullAt,
            syncError: pool.syncError,
            overlapMs: pool.overlapMs,
            shiftMs: pool.shiftMs,
        } : null,
        users: usersProvider.getUsers(),
        config: {
            fastIntervalMs: 1000,
            slowIntervalMs: 5000,
            fetchFallbackMs: 2000,
            offlineAfterMs: AGENT_ONLINE_MS,
            accessTokenTtlSec: ACCESS_TTL_SEC,
        },
    };
}

// ---------- Render HTML ----------

function loadTemplate() {
    try {
        const mtime = fs.statSync(TEMPLATE_FILE).mtimeMs;
        if (mtime !== templateMtime) {
            templateHtml = fs.readFileSync(TEMPLATE_FILE, 'utf8');
            templateMtime = mtime;
            log('template sv_dashboard.html dimuat ulang');
        }
    } catch (err) {
        log('gagal memuat ulang template, pakai versi terakhir:', err?.message || err);
    }
    return templateHtml;
}

function escapeScriptJson(obj) {
    return JSON.stringify(obj)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

function renderDashboardHtml(boot) {
    const tpl = loadTemplate();
    const marker = '/*__SV_BOOT__*/null';
    if (!tpl.includes(marker)) throw new Error('placeholder boot tidak ditemukan di template');
    return tpl.replace(marker, () => escapeScriptJson(boot));
}

// ---------- HTTP util ----------

function commonHeaders(extra = {}) {
    return {
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'no-store',
        ...extra,
    };
}

function sendJson(res, status, obj, extra = {}) {
    const body = JSON.stringify(obj);
    res.writeHead(status, commonHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...extra,
    }));
    res.end(body);
}

function sendHtml(res, status, html, extra = {}) {
    res.writeHead(status, commonHeaders({
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        ...extra,
    }));
    res.end(html);
}

function redirect(res, location, extra = {}) {
    res.writeHead(302, commonHeaders({ Location: location, ...extra }));
    res.end();
}

function corsHeaders(req) {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
    };
}

function readBody(req, limit = MAX_BODY) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let done = false;
        req.on('data', (chunk) => {
            if (done) return;
            total += chunk.length;
            if (total > limit) {
                done = true;
                const err = new Error('body terlalu besar');
                err.statusCode = 413;
                reject(err);
                req.resume();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (done) return;
            done = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', (err) => {
            if (done) return;
            done = true;
            reject(err);
        });
    });
}

function parseJsonBody(raw) {
    if (!raw) return {};
    try { return JSON.parse(raw); } catch { return null; }
}

function readRawBody(req, limit = SNAPSHOT_MAX_BYTES) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let done = false;
        req.on('data', (chunk) => {
            if (done) return;
            total += chunk.length;
            if (total > limit) {
                done = true;
                const err = new Error('body terlalu besar');
                err.statusCode = 413;
                reject(err);
                req.resume();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (done) return;
            done = true;
            resolve(Buffer.concat(chunks, total));
        });
        req.on('error', (err) => {
            if (done) return;
            done = true;
            reject(err);
        });
    });
}

// ---------- Login page ----------

const LOGIN_HTML = `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Login · Status VPS Kopa</title>
<style>
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:#060a13;color:#e8eefc;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
body{display:grid;place-items:center;min-height:100vh;padding:22px;background:
radial-gradient(900px 500px at 15% -10%,rgba(34,211,238,.16),transparent 60%),
radial-gradient(800px 520px at 100% 105%,rgba(167,139,250,.16),transparent 60%),#060a13}
.card{width:min(100%,390px);border:1px solid rgba(148,163,184,.16);background:linear-gradient(160deg,rgba(17,27,48,.96),rgba(9,15,29,.98));border-radius:24px;padding:28px 24px 22px;box-shadow:0 30px 80px rgba(0,0,0,.55)}
.logo{width:48px;height:48px;border-radius:15px;display:grid;place-items:center;font-weight:800;letter-spacing:.5px;background:linear-gradient(135deg,#22d3ee,#6366f1);color:#04101c;box-shadow:0 8px 26px rgba(34,211,238,.32);margin-bottom:16px}
h1{font-size:21px;margin:0 0 6px;letter-spacing:-.02em}
p{margin:0 0 20px;color:#93a4c3;font-size:13.5px;line-height:1.55}
label{display:block;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8ea0bf;margin-bottom:8px}
input{width:100%;border:1px solid rgba(148,163,184,.24);background:rgba(4,10,22,.72);color:#f1f5ff;border-radius:14px;padding:14px 15px;font-size:16px;outline:none;transition:border-color .2s,box-shadow .2s}
input:focus{border-color:#22d3ee;box-shadow:0 0 0 4px rgba(34,211,238,.14)}
button{width:100%;margin-top:14px;border:0;border-radius:14px;padding:14px;font-weight:800;font-size:15px;color:#04101c;background:linear-gradient(135deg,#67e8f9,#818cf8);cursor:pointer;transition:transform .15s,filter .2s}
button:active{transform:scale(.985)}button:disabled{filter:grayscale(.4);opacity:.7}
.err{min-height:20px;margin-top:12px;color:#fda4af;font-size:13px}
.note{margin-top:16px;padding-top:14px;border-top:1px solid rgba(148,163,184,.12);color:#7f90ae;font-size:12px;line-height:1.55}
a{color:#67e8f9}
</style></head>
<body><main class="card">
<div class="logo">AF</div>
<h1>Dashboard VPS</h1>
<p>Halaman ini dilindungi login owner. Masukkan password dashboard untuk melihat metrik real-time semua VPS.</p>
<form id="loginForm" method="post" action="/api/login">
<label for="password">Password owner</label>
<input id="password" name="password" type="password" autocomplete="current-password" placeholder="••••••••••••" required autofocus>
<button id="btn" type="submit">Masuk</button>
<div class="err" id="err"></div>
</form>
<div class="note">Link dari kartu <b>.sv</b> sudah berisi tiket login otomatis (berlaku 10 menit). Password manual tersimpan di VPS: <code>/root/bot_wa/sv_runtime/owner_password</code>.</div>
</main>
<script>
(function(){
  var form=document.getElementById('loginForm'),pass=document.getElementById('password'),btn=document.getElementById('btn'),err=document.getElementById('err');
  var q=new URLSearchParams(location.search); if(q.get('err')) err.textContent='Tiket login tidak valid atau sudah kedaluwarsa. Silakan login manual.';
  form.addEventListener('submit',async function(e){
    e.preventDefault(); err.textContent=''; btn.disabled=true; btn.textContent='Memeriksa...';
    try{
      var res=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json'},credentials:'same-origin',body:JSON.stringify({password:pass.value})});
      var data=await res.json().catch(function(){return {};});
      if(res.ok&&data.ok){ location.href='/dashboard'; return; }
      err.textContent=data.error||'Login gagal.';
    }catch(e){ err.textContent='Tidak dapat terhubung ke server.'; }
    btn.disabled=false; btn.textContent='Masuk';
  });
})();
</script></body></html>`;

const LOGIN_CSP = "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// ---------- Handlers ----------

function isFreshEnough() {
    const now = Date.now();
    const fresh = (id) => agentState[id] && agentState[id].lastSeen > 0 && now - agentState[id].lastSeen <= AGENT_ONLINE_MS;
    if (!fresh(CONTROL_AGENT_ID)) return false;
    const pool = readPoolState();
    if (pool?.activeId && fresh(pool.activeId)) return true;
    return INSTA_IDS.some((id) => fresh(id));
}

async function handleInternalCard(req, res) {
    if (!tunnelUrl || !/^https:\/\//i.test(tunnelUrl)) {
        sendJson(res, 503, { ok: false, error: 'Tunnel HTTPS belum siap. Coba lagi beberapa detik.' });
        return;
    }
    // Beri kesempatan agent yang baru bangun untuk mengirim data pertama.
    const deadline = Date.now() + CARD_WAIT_MS;
    while (!isFreshEnough() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
    }

    const now = Date.now();
    // Re-issue .sv mereset sesi kartu lama.
    revokeAllCardSessions();
    const sessionId = crypto.randomUUID();
    const expiresAt = now + REFRESH_TTL_SEC * 1000;
    sessions.set(sessionId, { createdAt: now, expiresAt, revoked: false });

    const access = signToken('access', sessionId, ACCESS_TTL_SEC);
    const refresh = issueRefreshToken(sessionId);
    const loginTicket = signToken('login', 'owner', LOGIN_TICKET_TTL_SEC, { gen: cardEpoch });
    const baseUrl = tunnelUrl;
    const dashboardUrl = `${baseUrl}/login`;
    const autoLoginUrl = `${baseUrl}/auth?ticket=${encodeURIComponent(loginTicket.token)}`;
    const snapshot = buildSnapshot(now);
    const label = buildLabel(snapshot, { autoLoginUrl, dashboardUrl });

    const boot = {
        mode: 'card',
        baseUrl,
        agentIds: AGENT_IDS.slice(),
        controlAgentId: CONTROL_AGENT_ID,
        accessToken: access.token,
        accessExp: access.payload.exp * 1000,
        refreshToken: refresh.token,
        refreshExp: refresh.exp * 1000,
        dashboardUrl,
        autoLoginUrl,
        initial: snapshot,
        builtAt: now,
        version: 1,
    };
    let html;
    try {
        html = renderDashboardHtml(boot);
    } catch (err) {
        log('gagal render kartu:', err?.message || err);
        sendJson(res, 500, { ok: false, error: 'Gagal merender kartu HTML.' });
        return;
    }
    log('kartu .sv baru dibuat; sesi', sessionId.slice(0, 8), '; tunnel', baseUrl);
    sendJson(res, 200, {
        ok: true,
        html,
        label,
        url: baseUrl,
        dashboardUrl,
        autoLoginUrl,
        accessExp: boot.accessExp,
        refreshExp: boot.refreshExp,
        accessTtlSec: ACCESS_TTL_SEC,
        builtAt: now,
        snapshot,
    });
}

async function handleLogin(req, res) {
    const ip = getClientIp(req);
    const now = Date.now();
    let attempt = loginAttempts.get(ip);
    if (attempt && now > attempt.resetAt) { loginAttempts.delete(ip); attempt = null; }
    if (attempt && attempt.count >= 7) {
        sendJson(res, 429, { ok: false, error: 'Terlalu banyak percobaan. Coba lagi beberapa menit.' });
        return;
    }
    let raw = '';
    try { raw = await readBody(req, 16 * 1024); } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: 'Permintaan tidak valid.' });
        return;
    }
    const ctype = String(req.headers['content-type'] || '');
    let password = '';
    let isForm = false;
    if (ctype.includes('application/json')) {
        const body = parseJsonBody(raw);
        password = String(body?.password ?? '');
    } else {
        isForm = true;
        const params = new URLSearchParams(raw);
        password = String(params.get('password') ?? '');
    }
    const ok = password.length > 0 && safeEqualText(password, OWNER_PASSWORD);
    if (!ok) {
        attempt = attempt || { count: 0, resetAt: now + 5 * 60 * 1000 };
        attempt.count += 1;
        loginAttempts.set(ip, attempt);
        if (isForm) {
            res.writeHead(303, commonHeaders({ Location: '/login?err=1' }));
            res.end();
            return;
        }
        sendJson(res, 401, { ok: false, error: 'Password salah.' });
        return;
    }
    loginAttempts.delete(ip);
    const cookie = makeSessionCookie(req);
    if (isForm) {
        res.writeHead(303, commonHeaders({ Location: '/dashboard', 'Set-Cookie': cookie }));
        res.end();
        return;
    }
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
}

async function handleAuthTicket(req, res, parsedUrl) {
    // Tiket login bertanda tangan HMAC, berlaku 10 menit, dan boleh dipakai
    // ulang dalam rentang itu (link di kartu juga bisa di-prefetch WA).
    // Tiket terikat cardEpoch: .sv ulang / .btl membuat semua link lama gugur.
    const ticket = parsedUrl.searchParams.get('ticket') || '';
    const payload = verifySignedToken(ticket, 'login');
    if (!payload || payload.sub !== 'owner' || payload.gen !== cardEpoch) {
        redirect(res, '/login?err=1');
        return;
    }
    redirect(res, '/dashboard', { 'Set-Cookie': makeSessionCookie(req) });
}

function sendWebDashboard(req, res) {
    let html;
    try {
        html = renderDashboardHtml({ mode: 'web', baseUrl: '', agentIds: AGENT_IDS.slice(), controlAgentId: CONTROL_AGENT_ID, builtAt: Date.now(), version: 1 });
    } catch (err) {
        log('gagal render dashboard web:', err?.message || err);
        sendHtml(res, 500, '<!doctype html><meta charset="utf-8"><body style="background:#060a13;color:#fff;font-family:sans-serif;padding:24px">Gagal memuat dashboard.</body>');
        return;
    }
    sendHtml(res, 200, html, {
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    });
}

async function handleApiMetrics(req, res) {
    const cors = corsHeaders(req);
    const authHeader = String(req.headers.authorization || '');
    let authed = false;
    let via = '';
    if (authHeader.startsWith('Bearer ')) {
        const info = verifyAccessToken(authHeader.slice(7).trim());
        if (info) { authed = true; via = info.scope; }
    } else if (getSessionPayload(req)) {
        authed = true;
        via = 'cookie';
    }
    if (!authed) {
        sendJson(res, 401, { ok: false, error: 'Tidak terautentikasi atau token kedaluwarsa.' }, cors);
        return;
    }
    sendJson(res, 200, { ok: true, via, ...buildSnapshot() }, cors);
}

async function handleTokenRefresh(req, res) {
    const cors = corsHeaders(req);
    let raw = '';
    try { raw = await readBody(req, 16 * 1024); } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: 'Permintaan tidak valid.' }, cors);
        return;
    }
    const body = parseJsonBody(raw) || {};
    const refreshToken = String(body.refreshToken || body.refresh || req.headers['x-sv-refresh'] || '');
    const payload = verifySignedToken(refreshToken, 'refresh');
    if (!payload) {
        sendJson(res, 401, { ok: false, error: 'Refresh token tidak valid atau kedaluwarsa.' }, cors);
        return;
    }
    const sess = sessions.get(payload.sub);
    if (!sess || sess.revoked || sess.expiresAt <= Date.now()) {
        sendJson(res, 401, { ok: false, error: 'Sesi kartu sudah dicabut atau berakhir. Ketik .sv lagi.' }, cors);
        return;
    }
    const access = signToken('access', payload.sub, ACCESS_TTL_SEC);
    sendJson(res, 200, {
        ok: true,
        token: access.token,
        accessToken: access.token,
        exp: access.payload.exp * 1000,
        ttl: ACCESS_TTL_SEC,
    }, cors);
}

function handleWsTicket(req, res) {
    if (!getSessionPayload(req)) {
        sendJson(res, 401, { ok: false, error: 'Login diperlukan.' });
        return;
    }
    const access = signToken('web', 'web', ACCESS_TTL_SEC);
    sendJson(res, 200, {
        ok: true,
        token: access.token,
        exp: access.payload.exp * 1000,
        ttl: ACCESS_TTL_SEC,
    });
}

async function handleInternalAgent(req, res) {
    if (!checkAgentAuth(req)) {
        sendJson(res, 401, { ok: false, error: 'Token agent tidak valid.' });
        return;
    }
    let raw = '';
    try { raw = await readBody(req, MAX_BODY); } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: 'Body tidak valid.' });
        return;
    }
    const body = parseJsonBody(raw);
    if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, error: 'JSON tidak valid.' });
        return;
    }
    const agentId = String(body.agentId || '');
    if (!AGENT_IDS.includes(agentId)) {
        sendJson(res, 400, { ok: false, error: 'agentId tidak dikenal.' });
        return;
    }
    const fast = body.fast;
    if (!fast || typeof fast !== 'object' || Array.isArray(fast) || !Number.isFinite(Number(fast.ts))) {
        sendJson(res, 400, { ok: false, error: 'Payload fast tidak valid.' });
        return;
    }
    const slow = body.slow;
    if (slow != null && (typeof slow !== 'object' || Array.isArray(slow))) {
        sendJson(res, 400, { ok: false, error: 'Payload slow tidak valid.' });
        return;
    }
    const now = Date.now();
    const st = agentState[agentId];
    st.lastSeen = now;
    st.fast = fast;
    if (slow && typeof slow === 'object') {
        st.slow = slow;
        st.lastSlowAt = now;
    }
    st.lastFastAt = now;
    scheduleBroadcast(120);
    sendJson(res, 200, { ok: true, serverTs: now });
}

async function handleInternalBotHeartbeat(req, res) {
    const headerNode = String(req.headers['x-sv-node'] || '').trim();
    const nodeId = checkNodeAuth(req, headerNode);
    if (!nodeId) {
        sendJson(res, 401, { ok: false, error: 'Token node tidak valid.' });
        return;
    }
    let raw = '';
    try { raw = await readBody(req, 16 * 1024); } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: 'Body tidak valid.' });
        return;
    }
    const body = parseJsonBody(raw);
    if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, error: 'JSON tidak valid.' });
        return;
    }
    if (body.nodeId && String(body.nodeId) !== nodeId) {
        sendJson(res, 400, { ok: false, error: 'nodeId tidak cocok.' });
        return;
    }
    const leaseId = typeof body.leaseId === 'string' ? body.leaseId.trim() : '';
    const epoch = Number(body.epoch);
    if (!leaseId || leaseId.length > 128 || !Number.isFinite(epoch)) {
        sendJson(res, 400, { ok: false, error: 'leaseId/epoch tidak valid.' });
        return;
    }
    const now = Date.now();
    const lease = readBotLease();
    const leaseValid = !!(lease
        && lease.activeId === nodeId
        && lease.leaseId === leaseId
        && Number(lease.epoch) === epoch);
    // appConnected = kesiapan aplikasi generic; waConnected = alias lama bot WhatsApp.
    // Keduanya disimpan agar supervisor profil apa pun bisa membaca arti yang sama.
    const appConnected = body.appConnected === true || body.waConnected === true;
    const appConnectedAt = Number(body.appConnectedAt ?? body.waConnectedAt) || 0;
    writeBotHeartbeat(nodeId, {
        nodeId,
        leaseId,
        epoch,
        pid: Number(body.pid) || 0,
        botStartedAt: Number(body.botStartedAt) || 0,
        appConnected,
        appConnectedAt,
        waConnected: appConnected,
        waConnectedAt: appConnectedAt,
        appProfile: typeof body.appProfile === 'string' ? body.appProfile.slice(0, 80) : '',
        leaseValid,
        lastSeenAt: now,
    });
    if (leaseValid) scheduleBroadcast(120);
    sendJson(res, 200, {
        ok: true,
        serverTs: now,
        leaseValid,
        leaseId: lease?.leaseId || null,
        epoch: lease?.epoch ?? null,
        activeId: lease?.activeId || null,
    });
}

async function handleInternalSnapshotUpload(req, res) {
    const nodeId = checkNodeAuth(req, String(req.headers['x-sv-node'] || '').trim());
    if (!nodeId) {
        sendJson(res, 401, { ok: false, error: 'Token node tidak valid.' });
        return;
    }
    let buf;
    try {
        buf = await readRawBody(req, SNAPSHOT_MAX_BYTES);
    } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Body tidak valid.' });
        return;
    }
    if (buf.length < 35 || !buf.subarray(0, SNAPSHOT_MAGIC.length).equals(SNAPSHOT_MAGIC)) {
        sendJson(res, 400, { ok: false, error: 'Format snapshot terenkripsi tidak valid.' });
        return;
    }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const id = crypto.randomBytes(12).toString('hex');
    try {
        fs.mkdirSync(SNAPSHOT_INBOX_DIR, { recursive: true, mode: 0o700 });
        const tmp = `${path.join(SNAPSHOT_INBOX_DIR, id)}.bin.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
        fs.writeFileSync(tmp, buf, { mode: 0o600 });
        try { fs.chmodSync(tmp, 0o600); } catch {}
        fs.renameSync(tmp, path.join(SNAPSHOT_INBOX_DIR, `${id}.bin`));
    } catch {
        sendJson(res, 500, { ok: false, error: 'Gagal menyimpan snapshot.' });
        return;
    }
    log('snapshot upload dari', nodeId, id, buf.length, 'byte');
    sendJson(res, 200, { ok: true, id, bytes: buf.length, sha256, nodeId });
}

async function handleInternalSnapshotDownload(req, res, pathname) {
    const nodeId = checkNodeAuth(req, String(req.headers['x-sv-node'] || '').trim());
    if (!nodeId) {
        sendJson(res, 401, { ok: false, error: 'Token node tidak valid.' });
        return;
    }
    const id = String(pathname || '').slice('/internal/snapshot/download/'.length);
    if (!/^[a-f0-9]{24}$/.test(id)) {
        sendJson(res, 400, { ok: false, error: 'ID snapshot tidak valid.' });
        return;
    }
    const file = path.join(SNAPSHOT_OUTBOX_DIR, `${id}.bin`);
    let buf;
    try { buf = fs.readFileSync(file); } catch {
        sendJson(res, 404, { ok: false, error: 'Snapshot tidak ditemukan.' });
        return;
    }
    log('snapshot download ke', nodeId, id, buf.length, 'byte');
    res.writeHead(200, commonHeaders({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    }));
    res.end(buf);
}

function handleInternalRegisterTunnel(req, res, raw) {
    if (!checkInternal(req)) {
        sendJson(res, 401, { ok: false, error: 'Secret internal tidak valid.' });
        return;
    }
    const body = parseJsonBody(raw) || {};
    const url = String(body.url || '').trim();
    if (url && !validTunnelUrl(url)) {
        sendJson(res, 400, { ok: false, error: 'URL tunnel harus https://*.trycloudflare.com' });
        return;
    }
    tunnelUrl = url;
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
        const tmp = `${TUNNEL_URL_FILE}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, tunnelUrl + '\n', { mode: 0o600 });
        fs.renameSync(tmp, TUNNEL_URL_FILE);
    } catch (err) {
        log('gagal menulis tunnel_url:', err?.message || err);
    }
    log('tunnel URL diperbarui:', tunnelUrl || '(kosong)');
    sendJson(res, 200, { ok: true, url: tunnelUrl });
}

async function handleRequest(req, res) {
    let parsedUrl;
    try {
        parsedUrl = new URL(req.url || '/', 'http://localhost');
    } catch {
        sendJson(res, 400, { ok: false, error: 'URL tidak valid.' });
        return;
    }
    const pathname = parsedUrl.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS' && (pathname === '/api/metrics' || pathname === '/api/token/refresh')) {
        res.writeHead(204, commonHeaders(corsHeaders(req)));
        res.end();
        return;
    }

    if (method === 'GET' && pathname === '/health') {
        const now = Date.now();
        const pool = readPoolState();
        sendJson(res, 200, {
            ok: true,
            service: 'sv-realtime',
            ts: now,
            tunnelReady: !!tunnelUrl,
            agents: Object.fromEntries(AGENT_IDS.map((id) => [id, {
                online: agentState[id].lastSeen > 0 && now - agentState[id].lastSeen <= AGENT_ONLINE_MS,
                lastSeen: agentState[id].lastSeen || 0,
            }])),
            pool: pool ? {
                activeId: pool.activeId,
                shiftEndsAt: pool.shiftEndsAt,
                updatedAt: pool.updatedAt,
                nodes: Object.fromEntries(INSTA_IDS.map((id) => [id, pool.nodes[id]?.status || 'OFFLINE'])),
            } : null,
            lease: (() => {
                const lease = readBotLease();
                return lease ? { activeId: lease.activeId, epoch: lease.epoch, updatedAt: lease.updatedAt } : null;
            })(),
            clients: wss.clients.size,
        });
        return;
    }

    if (method === 'GET' && pathname === '/') {
        redirect(res, '/dashboard');
        return;
    }

    if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204, commonHeaders());
        res.end();
        return;
    }

    if (method === 'GET' && pathname === '/login') {
        if (getSessionPayload(req)) {
            redirect(res, '/dashboard');
            return;
        }
        sendHtml(res, 200, LOGIN_HTML, { 'Content-Security-Policy': LOGIN_CSP });
        return;
    }

    if (method === 'POST' && pathname === '/api/login') {
        await handleLogin(req, res);
        return;
    }

    if (method === 'POST' && pathname === '/api/logout') {
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie(req) });
        return;
    }

    if (method === 'GET' && pathname === '/auth') {
        await handleAuthTicket(req, res, parsedUrl);
        return;
    }

    if (method === 'GET' && pathname === '/dashboard') {
        if (!getSessionPayload(req)) {
            redirect(res, '/login');
            return;
        }
        sendWebDashboard(req, res);
        return;
    }

    if (method === 'GET' && pathname === '/api/ws-ticket') {
        handleWsTicket(req, res);
        return;
    }

    if (method === 'GET' && pathname === '/api/metrics') {
        await handleApiMetrics(req, res);
        return;
    }

    if (method === 'POST' && pathname === '/api/token/refresh') {
        await handleTokenRefresh(req, res);
        return;
    }

    if (method === 'POST' && pathname === '/internal/agent') {
        await handleInternalAgent(req, res);
        return;
    }

    if (method === 'POST' && pathname === '/internal/bot/heartbeat') {
        await handleInternalBotHeartbeat(req, res);
        return;
    }

    if (pathname.startsWith('/internal/')) {
        const isSnapshotUpload = method === 'POST' && pathname === '/internal/snapshot/upload';
        const isSnapshotDownload = method === 'GET' && pathname.startsWith('/internal/snapshot/download/');
        const allowNode = pathname === '/internal/card' || pathname === '/internal/revoke' || isSnapshotUpload || isSnapshotDownload;
        if (!checkInternal(req) && !(allowNode && checkNodeAuth(req))) {
            sendJson(res, 401, { ok: false, error: 'Secret internal tidak valid.' });
            return;
        }
        if (isSnapshotUpload) {
            await handleInternalSnapshotUpload(req, res);
            return;
        }
        if (isSnapshotDownload) {
            await handleInternalSnapshotDownload(req, res, pathname);
            return;
        }
        if (method === 'POST' && pathname === '/internal/register-tunnel') {
            let raw = '';
            try { raw = await readBody(req, 16 * 1024); } catch {}
            handleInternalRegisterTunnel(req, res, raw);
            return;
        }
        if (method === 'POST' && pathname === '/internal/card') {
            await handleInternalCard(req, res);
            return;
        }
        if (method === 'POST' && pathname === '/internal/revoke') {
            const revoked = revokeAllCardSessions();
            log('sesi kartu dicabut via .btl/revoke:', revoked);
            sendJson(res, 200, { ok: true, revoked, existed: revoked > 0, cardEpoch });
            return;
        }
        if (method === 'GET' && pathname === '/internal/status') {
            sendJson(res, 200, {
                ok: true,
                tunnelUrl,
                agents: agentState,
                sessions: [...sessions.entries()].map(([id, s]) => ({ id, createdAt: s.createdAt, expiresAt: s.expiresAt, revoked: s.revoked })),
                clients: wss.clients.size,
                uptimeSec: Math.round(process.uptime()),
            });
            return;
        }
    }

    sendJson(res, 404, { ok: false, error: 'Tidak ditemukan.' });
}

// ---------- WebSocket ----------

const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
        log('request error:', err?.message || err);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Kesalahan server.' });
        else try { res.end(); } catch {}
    });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

server.on('upgrade', (req, socket, head) => {
    let parsed;
    try { parsed = new URL(req.url || '/', 'http://localhost'); } catch { socket.destroy(); return; }
    if (parsed.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
    }
    const token = parsed.searchParams.get('token') || '';
    const info = verifyAccessToken(token);
    if (!info) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
        ws._scope = info.scope;
        ws._sessionId = info.sub;
        ws._tokenExp = info.exp * 1000;
        ws._alive = true;
        wss.emit('connection', ws, req);
    });
});

wss.on('connection', (ws) => {
    ws.on('pong', () => { ws._alive = true; });
    ws.on('message', (data) => {
        if (data.length > 512) return;
        try {
            const msg = JSON.parse(String(data));
            if (msg?.type === 'ping') ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        } catch {}
    });
    ws.on('error', () => {});
    try {
        ws.send(JSON.stringify(buildSnapshot()));
    } catch {}
});

// ---------- Broadcast & heartbeat ----------

let broadcastTimer = null;
let lastBroadcastAt = 0;

function broadcastSnapshot(snapshot) {
    const data = JSON.stringify(snapshot || buildSnapshot());
    lastBroadcastAt = Date.now();
    for (const ws of wss.clients) {
        if (ws.readyState !== 1) continue;
        if (Date.now() >= (ws._tokenExp || 0)) {
            try { ws.close(4001, 'token expired'); } catch {}
            continue;
        }
        try { ws.send(data); } catch {}
    }
}

function scheduleBroadcast(delay = 120) {
    if (broadcastTimer) return;
    const wait = Math.max(0, Math.min(delay, Math.max(0, 250 - (Date.now() - lastBroadcastAt))));
    broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        broadcastSnapshot();
    }, wait);
}

// Heartbeat: snapshot tiap 1 detik (untuk status online/offline & grafik),
// plus pengecekan token akses berumur pendek.
setInterval(() => {
    broadcastSnapshot();
}, 1000).unref?.();

// Bersihkan sesi kartu yang sudah dicabut/kedaluwarsa agar map tidak membengkak.
setInterval(() => {
    const now = Date.now();
    for (const [id, sess] of sessions) {
        if (sess.revoked || sess.expiresAt <= now) sessions.delete(id);
    }
}, 10 * 60 * 1000).unref?.();

// Ping protokol untuk mendeteksi koneksi mati.
setInterval(() => {
    for (const ws of wss.clients) {
        if (ws._alive === false) {
            try { ws.terminate(); } catch {}
            continue;
        }
        ws._alive = false;
        try { ws.ping(); } catch {}
    }
}, 15000).unref?.();

// ---------- Lifecycle ----------

server.on('error', (err) => {
    console.error(new Date().toISOString(), '[sv-realtime] server error:', err?.message || err);
});

server.listen(PORT, HOST, () => {
    log(`mendengarkan di http://${HOST}:${PORT} (di belakang tunnel HTTPS)`);
    log('template:', TEMPLATE_FILE, '| data:', DATA_DIR);
    if (tunnelUrl) log('tunnel URL tersimpan:', tunnelUrl);
    else log('menunggu registrasi tunnel dari sv_tunnel.js');
});

function shutdown(sig) {
    log('berhenti (', sig, ')');
    for (const ws of wss.clients) {
        try { ws.close(1001, 'shutdown'); } catch {}
    }
    try { server.close(); } catch {}
    setTimeout(() => process.exit(0), 300);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log('unhandledRejection:', err?.message || err));
process.on('uncaughtException', (err) => log('uncaughtException:', err?.message || err));
