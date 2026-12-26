// ===== sv_instabox_api.js — Klien REST lifecycle Instabox (start/stop/status) =====
// Kunci API disimpan HANYA di file instabox_keys.json (mode 600) di vps-bot.
// Machine ID 4 node disimpan di file machine_ids.json (satu direktori dengan
// instabox_keys.json) atau lewat env SV_MACHINE_IDS_FILE.
// Modul ini tidak pernah menulis/melog nilai kunci; pesan error selalu
// dibersihkan dari kunci sebelum dikembalikan/dilog.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export const API_BASE = 'https://api.instabox.sh';
const DEFAULT_NODE_IDS = ['vps-insta', 'vps-insta-2', 'vps-insta-3', 'vps-insta-4'];
export const NODE_IDS = (() => {
    const raw = String(process.env.SV_IP_NODE_IDS || process.env.SV_NODE_IDS || '').split(',').map((v) => v.trim()).filter(Boolean);
    return [...new Set(raw.length ? raw : DEFAULT_NODE_IDS)];
})();

function parseMachineIds(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const nodeId of NODE_IDS) {
        const val = typeof raw[nodeId] === 'string' ? raw[nodeId].trim() : '';
        if (/^[A-Za-z0-9_-]{3,80}$/.test(val)) out[nodeId] = val;
    }
    return out;
}

export function loadMachineIds(file) {
    try {
        return parseMachineIds(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch {
        return {};
    }
}

export const MACHINE_IDS = {};

export class InstaApiError extends Error {
    constructor(message, extra = {}) {
        super(message);
        this.name = 'InstaApiError';
        this.status = extra.status || 0;
        this.code = extra.code || '';
        this.retryable = !!extra.retryable;
        this.retryAfterSeconds = Number(extra.retryAfterSeconds) || 0;
        this.operationId = extra.operationId || null;
        this.kind = extra.kind || 'api';
    }
}

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseMachineList(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.machines)) return data.machines;
    if (data && data.data && Array.isArray(data.data.machines)) return data.data.machines;
    return [];
}

function parseIsoMs(value) {
    if (!value) return 0;
    const ts = Date.parse(String(value));
    return Number.isFinite(ts) ? ts : 0;
}

export function summarizeMachine(m) {
    if (!m || typeof m !== 'object') return null;
    const state = String(m.state || m.status || 'unknown');
    const ready = state === 'running' && m.runtime?.ready !== false;
    return {
        id: m.id,
        name: m.name || '',
        state,
        desiredState: m.desiredState || '',
        ready,
        readyAt: parseIsoMs(m.readyAt || m.runtime?.readyAt),
        runStartedAt: parseIsoMs(m.runStartedAt),
        maxRunMinutes: Number(m.maxRunMinutes) || 0,
        cooldownUntil: parseIsoMs(m.cooldownUntil),
        cooldownReason: m.cooldownReason || '',
        autoSuspendedAt: parseIsoMs(m.autoSuspendedAt),
        free: m.free === true,
        lastError: m.lastError ? { code: m.lastError.code || '', message: String(m.lastError.message || '').slice(0, 160) } : null,
    };
}

export function createInstaboxClient({
    keysFile,
    machineIdsFile,
    baseUrl = API_BASE,
    fetchImpl = (...args) => fetch(...args),
    logger = () => {},
    sleep = sleepDefault,
    now = Date.now,
} = {}) {
    if (!keysFile) throw new Error('instabox: keysFile wajib diisi');
    const machineIdsPath = machineIdsFile || process.env.SV_MACHINE_IDS_FILE || path.join(path.dirname(keysFile), 'machine_ids.json');
    let keysCache = { mtimeMs: -1, keys: {} };
    let machineIdsCache = { mtimeMs: -1, ids: {} };

    function loadMachineIdsCached() {
        let st;
        try { st = fs.statSync(machineIdsPath); } catch {
            machineIdsCache = { mtimeMs: -1, ids: {} };
            return {};
        }
        if (st.mtimeMs === machineIdsCache.mtimeMs) return machineIdsCache.ids;
        const ids = loadMachineIds(machineIdsPath);
        machineIdsCache = { mtimeMs: st.mtimeMs, ids };
        return ids;
    }

    function machineIdFor(nodeId) {
        return loadMachineIdsCached()[nodeId] || MACHINE_IDS[nodeId] || '';
    }

    function loadKeys() {
        let st;
        try { st = fs.statSync(keysFile); } catch (err) {
            throw new InstaApiError('File kunci Instabox tidak dapat dibaca.', { kind: 'config' });
        }
        if (st.mtimeMs === keysCache.mtimeMs) return keysCache.keys;
        let parsed;
        try { parsed = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch {
            throw new InstaApiError('File kunci Instabox bukan JSON valid.', { kind: 'config' });
        }
        const keys = {};
        for (const [id, val] of Object.entries(parsed || {})) {
            if (typeof val === 'string' && val.trim().length >= 16) keys[id] = val.trim();
        }
        keysCache = { mtimeMs: st.mtimeMs, keys };
        return keys;
    }

    function keyFor(nodeId) {
        const key = loadKeys()[nodeId];
        if (!key) throw new InstaApiError(`Kunci API untuk ${nodeId} belum tersedia.`, { kind: 'config' });
        return key;
    }

    function redact(text) {
        let out = String(text || '');
        try {
            for (const key of Object.values(loadKeys())) {
                if (key && key.length >= 8) out = out.split(key).join('[redacted]');
            }
        } catch {}
        return out.replace(/ibk_[A-Za-z0-9._-]+/g, '[redacted]').slice(0, 400);
    }

    async function request(nodeId, method, pathname, { body, timeoutMs = 20000, idempotencyKey, retries = 0 } = {}) {
        const key = keyFor(nodeId);
        const headers = {
            'X-API-Key': key,
            accept: 'application/json',
        };
        if (body !== undefined) headers['content-type'] = 'application/json';
        if (method !== 'GET' && idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
        let lastErr = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            let res;
            try {
                res = await fetchImpl(`${baseUrl}${pathname}`, {
                    method,
                    headers,
                    body: body === undefined ? undefined : JSON.stringify(body),
                    signal: AbortSignal.timeout(timeoutMs),
                });
            } catch (err) {
                lastErr = new InstaApiError(`API Instabox tidak dapat dihubungi (${nodeId}): ${redact(err?.message || err)}`, { kind: 'network', retryable: true });
                if (attempt < retries) { await sleep(1000 * (attempt + 1)); continue; }
                throw lastErr;
            }
            const text = await res.text().catch(() => '');
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch {}
            if (res.ok) return data;
            const e = data?.error || {};
            const message = redact(e.message || `HTTP ${res.status}`);
            const retryAfter = Number(e.retryAfterSeconds) || Number(res.headers.get('retry-after')) || 0;
            const apiErr = new InstaApiError(`${e.code || `HTTP ${res.status}`}: ${message}`, {
                status: res.status,
                code: e.code || '',
                retryable: e.retryable === true || res.status === 429 || res.status >= 500,
                retryAfterSeconds: retryAfter,
                operationId: e.operationId || null,
                kind: e.code === 'machine_cooldown' ? 'cooldown' : 'api',
            });
            if (apiErr.retryable && (res.status >= 500 || res.status === 429) && attempt < retries) {
                await sleep(Math.min(5000, (retryAfter || 2) * 1000));
                lastErr = apiErr;
                continue;
            }
            throw apiErr;
        }
        throw lastErr || new InstaApiError('API Instabox gagal.');
    }

    async function listMachines(nodeId) {
        const data = await request(nodeId, 'GET', '/v1/machines');
        return parseMachineList(data);
    }

    async function getMachine(nodeId, machineId = machineIdFor(nodeId)) {
        if (!machineId) throw new InstaApiError(`Machine ID untuk ${nodeId} tidak dikenal.`, { kind: 'config' });
        const data = await request(nodeId, 'GET', `/v1/machines/${encodeURIComponent(machineId)}`);
        return data?.machine || data;
    }

    async function waitOperation(nodeId, operationId, { timeoutMs = 180000, pollMs = 1500 } = {}) {
        const deadline = now() + timeoutMs;
        let lastOp = null;
        while (now() < deadline) {
            let data;
            try {
                data = await request(nodeId, 'GET', `/v1/operations/${encodeURIComponent(operationId)}`, { timeoutMs: 15000 });
            } catch (err) {
                if (err?.kind === 'network') { await sleep(pollMs); continue; }
                throw err;
            }
            const op = data?.operation || data;
            lastOp = op;
            const state = String(op?.state || '');
            if (state === 'succeeded') return op;
            if (state === 'failed') {
                const e = op.error || {};
                throw new InstaApiError(`Operasi ${op.type || 'machine'} gagal: ${e.code || 'failed'}: ${redact(e.message || '')}`, {
                    code: e.code || 'operation_failed',
                    retryable: e.retryable === true,
                    kind: e.code === 'machine_cooldown' ? 'cooldown' : 'operation',
                    operationId,
                });
            }
            await sleep(pollMs);
        }
        throw new InstaApiError(`Operasi ${operationId} timeout setelah ${Math.round(timeoutMs / 1000)}s.`, {
            kind: 'timeout', retryable: true, operationId,
        });
    }

    function newIdemKey() {
        return crypto.randomUUID();
    }

    async function startMachine(nodeId, { timeoutMs = 180000, pollMs = 1500 } = {}) {
        const machineId = machineIdFor(nodeId);
        if (!machineId) throw new InstaApiError(`Machine ID untuk ${nodeId} tidak dikenal.`, { kind: 'config' });
        let current = null;
        try { current = await getMachine(nodeId, machineId); } catch {}
        let action = 'start';
        if (String(current?.state) === 'paused') {
            const cd = parseIsoMs(current?.cooldownUntil);
            if (cd > now()) return current;
            action = 'resume';
        }
        let data;
        try {
            data = await request(nodeId, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/${action}`, {
                body: {},
                idempotencyKey: newIdemKey(),
                retries: 1,
            });
        } catch (err) {
            if (action === 'resume' && (err?.status === 404 || err?.status === 405)) {
                data = await request(nodeId, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/start`, {
                    body: {},
                    idempotencyKey: newIdemKey(),
                    retries: 1,
                });
            } else if (err?.status === 409 && err?.operationId) {
                // 409 operation_conflict: ikuti operasi yang sedang berjalan.
                const op = await waitOperation(nodeId, err.operationId, { timeoutMs, pollMs });
                const m = op?.machine || await getMachine(nodeId, machineId);
                return m;
            } else {
                throw err;
            }
        }
        const op = data?.operation || data;
        if (op?.id) {
            if (op.state === 'failed') {
                const e = op.error || {};
                throw new InstaApiError(`Start gagal: ${e.code || 'failed'}: ${redact(e.message || '')}`, {
                    code: e.code || '', retryable: e.retryable === true, kind: e.code === 'machine_cooldown' ? 'cooldown' : 'operation',
                });
            }
            if (op.state !== 'succeeded') await waitOperation(nodeId, op.id, { timeoutMs, pollMs });
        }
        let m = op?.machine || null;
        // Verifikasi akhir lewat GET mesin (state & runtime.ready).
        const deadline = now() + Math.min(30000, timeoutMs);
        while (now() < deadline) {
            try { m = await getMachine(nodeId, machineId); } catch { /* pakai m terakhir */ }
            const sum = summarizeMachine(m);
            if (sum && (sum.state === 'running' && sum.ready)) return m;
            if (sum && sum.state === 'paused' && sum.cooldownUntil > now()) return m;
            await sleep(Math.min(1000, pollMs));
        }
        return m;
    }

    async function stopMachine(nodeId, { timeoutMs = 90000, pollMs = 1500 } = {}) {
        const machineId = machineIdFor(nodeId);
        if (!machineId) throw new InstaApiError(`Machine ID untuk ${nodeId} tidak dikenal.`, { kind: 'config' });
        let current = await getMachine(nodeId, machineId);
        if (String(current?.state) === 'stopped') return current;

        let body = {};
        if (String(current?.state) === 'paused') body = { discardMemory: true };
        let data;
        try {
            data = await request(nodeId, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/stop`, {
                body,
                idempotencyKey: newIdemKey(),
                retries: 1,
            });
        } catch (err) {
            if (err?.status === 409 && err?.operationId) {
                // Operasi lain sedang berjalan (mis. pause); tunggu lalu coba stop lagi.
                try { await waitOperation(nodeId, err.operationId, { timeoutMs: Math.min(timeoutMs, 45000), pollMs }); } catch {}
            } else if (err?.status === 409 && err?.retryable) {
                await sleep(3000);
            } else {
                throw err;
            }
            current = await getMachine(nodeId, machineId);
            if (String(current?.state) === 'stopped') return current;
            const retryBody = String(current?.state) === 'paused' ? { discardMemory: true } : {};
            data = await request(nodeId, 'POST', `/v1/machines/${encodeURIComponent(machineId)}/stop`, {
                body: retryBody,
                idempotencyKey: newIdemKey(),
                retries: 1,
            });
        }
        const op = data?.operation || data;
        if (op?.id && op.state !== 'succeeded') {
            try {
                await waitOperation(nodeId, op.id, { timeoutMs, pollMs });
            } catch (err) {
                if (err?.kind === 'cooldown') throw err;
                // Cek state akhir; bila sudah stopped anggap sukses.
                current = await getMachine(nodeId, machineId);
                if (String(current?.state) === 'stopped') return current;
                throw err;
            }
        }
        const deadline = now() + Math.min(20000, timeoutMs);
        while (now() < deadline) {
            try { current = await getMachine(nodeId, machineId); } catch { /* pakai terakhir */ }
            const state = String(current?.state || '');
            if (state === 'stopped') return current;
            await sleep(Math.min(1000, pollMs));
        }
        return current;
    }

    return {
        request,
        listMachines,
        getMachine,
        waitOperation,
        startMachine,
        resumeMachine: startMachine,
        stopMachine,
        summarizeMachine,
        parseIsoMs,
        redact,
    };
}

export default { createInstaboxClient, InstaApiError, MACHINE_IDS, summarizeMachine };
