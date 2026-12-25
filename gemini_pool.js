// Pool API key Gemini: mendukung beberapa akun (GEMINI_API_KEY, _2, _3, ...),
// rotasi round-robin, dan cooldown otomatis saat kena limit/error sementara.
// Modul ini tidak pernah mencetak nilai key.

export function collectGeminiApiKeys(env = process.env) {
    const source = env || {};
    const entries = [];
    const seen = new Set();
    const add = (name, value) => {
        const key = String(value || '').trim();
        if (!key || seen.has(key)) return;
        seen.add(key);
        entries.push({ name, key });
    };
    add('GEMINI_API_KEY', source.GEMINI_API_KEY);
    const extras = Object.keys(source)
        .map((name) => {
            const m = name.match(/^GEMINI_API_KEY_(\d+)$/);
            return m ? { name, n: Number(m[1]) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => a.n - b.n);
    for (const item of extras) add(item.name, source[item.name]);
    return entries.map((item, i) => ({ index: i + 1, name: item.name, key: item.key }));
}

export function parseGeminiRetryDelayMs(text) {
    const s = String(text || '');
    let ms = 0;
    const parseDur = (val, unit) => {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return unit.toLowerCase() === 'ms' ? n : n * 1000;
    };
    let m = s.match(/"retryDelay"\s*:\s*"([^"]+)"/i);
    if (m) {
        const dm = m[1].match(/^(\d+(?:\.\d+)?)\s*(ms|s)?$/i);
        if (dm) ms = parseDur(dm[1], dm[2] || 's');
    }
    if (!ms) {
        m = s.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*(ms|s)/i);
        if (m) ms = parseDur(m[1], m[2]);
    }
    if (!ms) {
        m = s.match(/retryDelay\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(ms|s)/i);
        if (m) ms = parseDur(m[1], m[2]);
    }
    if (ms > 0) return Math.min(600000, Math.max(1000, Math.round(ms)));
    return 0;
}

function extractStatus(err, lower) {
    const raw = err?.status ?? err?.statusCode ?? err?.code;
    if (typeof raw === 'number' && raw >= 400 && raw <= 599) return raw;
    if (typeof raw === 'string' && /^\d{3}$/.test(raw)) return Number(raw);
    const statusText = String(err?.status || err?.code || '').toUpperCase();
    const named = {
        RESOURCE_EXHAUSTED: 429,
        UNAUTHENTICATED: 401,
        PERMISSION_DENIED: 403,
        INVALID_ARGUMENT: 400,
        NOT_FOUND: 404,
        INTERNAL: 500,
        UNAVAILABLE: 503,
        DEADLINE_EXCEEDED: 504
    };
    if (named[statusText]) return named[statusText];
    const bracket = lower.match(/\[(4\d\d|5\d\d)[\s\]]/);
    if (bracket) return Number(bracket[1]);
    const word = lower.match(/\b(400|401|403|404|408|409|413|422|429|500|502|503|504)\b/);
    if (word) return Number(word[1]);
    return 0;
}

export function classifyGeminiError(err) {
    const message = String(err?.message || err || '');
    const lower = message.toLowerCase();
    const status = extractStatus(err, lower);
    const retryDelayMs = parseGeminiRetryDelayMs(message);

    if (status === 401 || status === 403 || /api[_ ]?key[_ ]?(?:not valid|invalid)|api_key_invalid|invalid api key|unauthenticated|permission_denied/.test(lower)) {
        return { retryable: true, cooldownMs: 600000, reason: 'auth', status };
    }
    if (status === 429 || /resource_exhausted|too many requests|quota exceeded|rate[ _-]?limit/.test(lower)) {
        return { retryable: true, cooldownMs: retryDelayMs || 60000, reason: 'quota/429', status };
    }
    if ([408, 500, 502, 503, 504].includes(status) || /service unavailable|overloaded|internal error|deadline exceeded|timed out|timeout|fetch failed|econnreset|etimedout|enotfound|eai_again|socket hang up|network error/.test(lower)) {
        const reason = status ? `server/${status}` : 'network';
        return { retryable: true, cooldownMs: retryDelayMs || 10000, reason, status };
    }
    if ([400, 404, 405, 409, 413, 422].includes(status) || /invalid_argument|bad request|role 'function' is not supported|not found|unsupported/.test(lower)) {
        return { retryable: false, cooldownMs: 0, reason: `fatal/${status || 'client'}`, status };
    }
    return { retryable: false, cooldownMs: 0, reason: status ? `fatal/${status}` : 'fatal', status };
}

export function sanitizeGeminiErrorText(input) {
    let s = String(input?.message || input || '');
    s = s.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
    s = s.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]');
    s = s.replace(/(x-goog-api-key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, '$1[REDACTED]');
    return s;
}

export function createGeminiKeyPool(entries, opts = {}) {
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    const list = (Array.isArray(entries) ? entries : [])
        .filter((e) => e && String(e.key || '').trim())
        .map((e, i) => ({
            index: Number.isFinite(Number(e.index)) ? Number(e.index) : i + 1,
            name: String(e.name || `GEMINI_API_KEY_${i + 1}`),
            key: String(e.key).trim()
        }));
    const cooldowns = new Map();
    let cursor = 0;

    const isAvailable = (entry, t) => {
        const c = cooldowns.get(entry.index);
        return !c || c.until <= t;
    };

    return {
        get size() { return list.length; },
        metadata() { return list.map((e) => ({ index: e.index, name: e.name })); },
        pick() {
            const t = now();
            const n = list.length;
            for (let offset = 0; offset < n; offset++) {
                const idx = (cursor + offset) % n;
                const entry = list[idx];
                if (isAvailable(entry, t)) {
                    cursor = (idx + 1) % n;
                    return entry;
                }
            }
            return null;
        },
        markCooldown(target, ms, reason = 'error') {
            const index = typeof target === 'object' && target ? target.index : target;
            const entry = list.find((e) => e.index === Number(index));
            if (!entry) return;
            const until = now() + Math.max(0, Number(ms) || 0);
            cooldowns.set(entry.index, { until, reason: String(reason || 'error') });
        },
        clearCooldown(target) {
            const index = typeof target === 'object' && target ? target.index : target;
            cooldowns.delete(Number(index));
        },
        availableCount() {
            const t = now();
            return list.filter((e) => isAvailable(e, t)).length;
        },
        nextAvailableInMs() {
            const t = now();
            let min = 0;
            for (const entry of list) {
                const c = cooldowns.get(entry.index);
                if (!c || c.until <= t) return 0;
                const wait = c.until - t;
                if (!min || wait < min) min = wait;
            }
            return min;
        },
        cooldownInfo() {
            const t = now();
            return [...cooldowns.entries()].map(([index, c]) => ({
                index,
                reason: c.reason,
                remainingMs: Math.max(0, c.until - t)
            }));
        }
    };
}

export async function runWithGeminiPool(pool, operationName, fn, opts = {}) {
    if (!pool || !pool.size) {
        const err = new Error('GEMINI_API_KEY belum disetel di file .env');
        err.code = 'GEMINI_NOT_CONFIGURED';
        throw err;
    }
    const log = typeof opts.log === 'function' ? opts.log : (...a) => console.warn(...a);
    const maxAttempts = pool.size;
    let attempts = 0;
    let lastErr = null;

    while (attempts < maxAttempts) {
        const entry = pool.pick();
        if (!entry) break;
        attempts++;
        try {
            return await fn(entry);
        } catch (err) {
            const info = classifyGeminiError(err);
            if (!info.retryable) {
                const safe = new Error(sanitizeGeminiErrorText(err).slice(0, 300) || 'Permintaan Gemini gagal.');
                try {
                    if (err?.status !== undefined) safe.status = err.status;
                    if (err?.statusCode !== undefined) safe.statusCode = err.statusCode;
                    if (err?.code !== undefined) safe.code = err.code;
                } catch {}
                safe.cause = err;
                throw safe;
            }
            pool.markCooldown(entry.index, info.cooldownMs, info.reason);
            lastErr = err;
            log(`[gemini-pool] ${operationName}: key #${entry.index} gagal (${info.reason}), pindah key berikutnya`);
        }
    }

    if (lastErr) {
        const err = new Error(sanitizeGeminiErrorText(lastErr).slice(0, 240) || 'Semua API key Gemini gagal.');
        err.code = 'GEMINI_ALL_FAILED';
        err.cause = lastErr;
        throw err;
    }
    const waitMs = pool.nextAvailableInMs ? pool.nextAvailableInMs() : 0;
    const err = new Error(`Semua API key Gemini sedang cooldown${waitMs ? ` (±${Math.ceil(waitMs / 1000)} dtk)` : ''}`);
    err.code = 'GEMINI_ALL_COOLDOWN';
    throw err;
}
