// ===== Ingatan global per-orang + riwayat grup bersama + catatan owner (PostgreSQL) =====
// - DM: riwayat per chat pribadi (user_number alias).
// - Grup: riwayat obrolan dipakai bersama seluruh anggota berdasarkan chat_id grup
//   (pesan pengguna sudah diberi label pengirim oleh index.js), sehingga konteks
//   obrolan lintas anggota/reply tetap tersambung. Setiap exchange grup juga
//   dicerminkan ke ingatan pribadi pengirim (prefix [Dari Grup]) untuk .ingatan
//   dan ringkasan konteks anggota.

export const MAX_HISTORY_MESSAGES = 20;
export const HISTORY_PAIR_LIMIT = MAX_HISTORY_MESSAGES / 2;

export function trimHistoryMessages(history, maxMessages = MAX_HISTORY_MESSAGES) {
    const items = Array.isArray(history) ? history.filter(Boolean) : [];
    const limit = Math.max(1, Number(maxMessages) || MAX_HISTORY_MESSAGES);
    const trimmed = items.slice(-limit);
    while (trimmed.length > 0 && trimmed[0]?.role !== 'user') trimmed.shift();
    return trimmed;
}

function placeholders(count) {
    return Array(count).fill(0).map((_, i) => `$${i + 1}`).join(',');
}

function digitsOnly(value) {
    return String(value ?? '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

export function createMemoryStore(db, options = {}) {
    const normalizeNumber = options.normalizeNumber || ((value) => {
        const clean = digitsOnly(value);
        if (clean === '32878108913709') return '6283853162123';
        return clean;
    });
    const normalizePhoneNumber = options.normalizePhoneNumber || ((value) => {
        let digits = digitsOnly(value);
        if (digits.startsWith('0')) digits = '62' + digits.slice(1);
        else if (digits.startsWith('8')) digits = '62' + digits;
        if (digits === '32878108913709') return '6283853162123';
        return digits;
    });
    const ownerCanonical = normalizeNumber(options.ownerCanonical || '6283853162123') || '6283853162123';
    const ownerNumbers = new Set(
        [ownerCanonical, ...(options.ownerNumbers || [ownerCanonical])]
            .map((n) => normalizeNumber(n))
            .filter(Boolean)
    );
    const isOwnerNumber = options.isOwnerNumber
        || ((num) => ownerNumbers.has(normalizeNumber(num)));
    const readStoredLidForPn = options.readStoredLidForPn || (() => null);
    const readPnForLid = options.readPnForLid || (() => null);
    const providedIsLidNumber = options.isStoredLidNumber;
    const maxHistoryMessages = Math.max(2, Number(options.maxHistoryMessages) || MAX_HISTORY_MESSAGES);

    const safeMapping = (fn, value) => {
        try {
            const result = fn(value);
            return result ? digitsOnly(result) : '';
        } catch {
            return '';
        }
    };

    const looksLikeLid = (original, num) => {
        if (String(original ?? '').toLowerCase().endsWith('@lid')) return true;
        if (typeof providedIsLidNumber === 'function') {
            try { return !!providedIsLidNumber(num); } catch { return false; }
        }
        return false;
    };

    async function ensureSchema() {
        if (typeof db.ensureSchema === 'function') await db.ensureSchema();
    }
    ensureSchema();

    // Cache in-memory untuk memangkas round-trip PostgreSQL via tunnel SSH (~240ms/RTT).
    const CACHE_TTL_MS = 120000;
    const historyCache = new Map();
    const ownerNotesCache = new Map();
    const cacheKeyFor = (aliases) => [...aliases].map(String).sort().join(',');
    const GROUP_MIRROR_PREFIX = 'groupmem:';
    const isGroupChatId = (chatId) => String(chatId || '').toLowerCase().endsWith('@g.us');
    const groupMirrorChatId = (chatId) => `${GROUP_MIRROR_PREFIX}${String(chatId || '')}`;
    const groupHistoryCacheKey = (chatId) => `group:${String(chatId || '')}`;
    const dmHistoryCacheKey = (chatId, aliases) => `dm:${String(chatId || '')}:${cacheKeyFor(aliases)}`;
    const keepBeforeAppend = Math.max(0, maxHistoryMessages - 2);
    function clearCache() {
        historyCache.clear();
        ownerNotesCache.clear();
    }

    function canonicalNumber(value) {
        const num = normalizeNumber(value);
        if (!num) return '';
        if (isOwnerNumber(num)) return ownerCanonical;
        if (looksLikeLid(value, num)) return num;
        if (!num.startsWith('62')) return num;
        const lid = safeMapping(readStoredLidForPn, num);
        return lid || num;
    }

    function aliasesFor(value) {
        const set = new Set();
        const add = (v) => {
            const num = normalizeNumber(v);
            if (num) set.add(num);
        };
        const raw = normalizeNumber(value);
        if (!raw) return [];
        const rawIsLid = looksLikeLid(value, raw);
        add(raw);
        const phone = rawIsLid ? raw : normalizePhoneNumber(raw);
        add(phone);
        const canon = canonicalNumber(raw);
        add(canon);
        if (isOwnerNumber(raw) || isOwnerNumber(phone) || isOwnerNumber(canon)) {
            add(ownerCanonical);
            for (const n of ownerNumbers) add(n);
            add('32878108913709');
        } else if (rawIsLid) {
            const pn = safeMapping(readPnForLid, canon) || safeMapping(readPnForLid, raw);
            if (pn) {
                add(pn);
                const lid = safeMapping(readStoredLidForPn, pn);
                if (lid) add(lid);
            }
        } else {
            const lid = safeMapping(readStoredLidForPn, phone)
                || safeMapping(readStoredLidForPn, canon)
                || safeMapping(readStoredLidForPn, raw);
            if (lid) {
                add(lid);
                const pn = safeMapping(readPnForLid, lid);
                if (pn) add(pn);
            }
        }
        return [...set];
    }

    async function getHistory(userNum, options = {}) {
        let limit = maxHistoryMessages;
        let chatId = '';
        let isGroup = false;
        if (typeof options === 'number') {
            limit = options;
        } else if (options && typeof options === 'object') {
            if (options.limit !== undefined) limit = options.limit;
            chatId = String(options.chatId || '');
            isGroup = Boolean(options.isGroup) || isGroupChatId(chatId);
        }
        const cap = Math.max(1, Math.min(maxHistoryMessages, Number(limit) || maxHistoryMessages));
        const groupMode = Boolean(isGroup && chatId);
        const aliases = aliasesFor(userNum);
        if (!groupMode && !aliases.length) return [];
        const cacheKey = groupMode
            ? groupHistoryCacheKey(chatId)
            : (chatId ? dmHistoryCacheKey(chatId, aliases) : cacheKeyFor(aliases));
        const now = Date.now();
        const cached = historyCache.get(cacheKey);
        let rows;
        if (cached && now - cached.at < CACHE_TTL_MS) {
            rows = cached.rows;
        } else {
            let dbRows;
            if (groupMode) {
                dbRows = await db.prepare(`
                    SELECT role, content FROM memories
                    WHERE chat_id = $1
                      AND content IS NOT NULL AND content != ''
                    ORDER BY id DESC LIMIT $2
                `).all(chatId, maxHistoryMessages);
            } else if (chatId) {
                const aliasParams = aliases.map((_, i) => `$${i + 2}`).join(',');
                dbRows = await db.prepare(`
                    SELECT role, content FROM memories
                    WHERE chat_id = $1 AND user_number IN (${aliasParams})
                      AND content IS NOT NULL AND content != ''
                    ORDER BY id DESC LIMIT $${aliases.length + 2}
                `).all(chatId, ...aliases, maxHistoryMessages);
            } else {
                dbRows = await db.prepare(`
                    SELECT role, content FROM memories
                    WHERE user_number IN (${placeholders(aliases.length)})
                      AND content IS NOT NULL AND content != ''
                    ORDER BY id DESC LIMIT $${aliases.length + 1}
                `).all(...aliases, maxHistoryMessages);
            }
            rows = dbRows.reverse().map((row) => ({
                role: row.role === 'model' ? 'model' : 'user',
                content: String(row.content)
            }));
            historyCache.set(cacheKey, { at: now, rows });
        }
        return rows.slice(-cap).map((row) => ({
            role: row.role,
            parts: [{ text: row.content }]
        }));
    }

    // Tambah satu exchange (user + model) secara atomik tanpa menimpa riwayat
    // pengguna lain. Grup disimpan per chat_id grup (dipakai bersama) + dicerminkan
    // ke ingatan pribadi pengirim; DM disimpan per chat_id pribadi.
    async function appendExchange(chatId, userNum, isGroup, userText, modelText) {
        const cid = String(chatId || '');
        const userContent = String(userText ?? '');
        const modelContent = String(modelText ?? '');
        if (!cid || !userContent.trim() || !modelContent.trim()) return 0;
        const groupMode = Boolean(isGroup) || isGroupChatId(cid);
        if (groupMode) {
            const key = canonicalNumber(userNum);
            if (key) {
                const mirrorChat = groupMirrorChatId(cid);
                const mirrorUser = `[Dari Grup] ${userContent}`;
                await db.prepare(`
                    WITH del_group AS (
                        DELETE FROM memories WHERE id IN (
                            SELECT id FROM memories
                            WHERE chat_id = $1
                            ORDER BY id DESC OFFSET ${keepBeforeAppend}
                        )
                    ),
                    ins_group AS (
                        INSERT INTO memories (chat_id, user_number, role, content)
                        VALUES ($1, '', 'user', $2), ($1, '', 'model', $3)
                    ),
                    del_mirror AS (
                        DELETE FROM memories WHERE id IN (
                            SELECT id FROM memories
                            WHERE chat_id = $4 AND user_number = $5
                            ORDER BY id DESC OFFSET ${keepBeforeAppend}
                        )
                    ),
                    ins_mirror AS (
                        INSERT INTO memories (chat_id, user_number, role, content)
                        VALUES ($4, $5, 'user', $6), ($4, $5, 'model', $3)
                    )
                    SELECT 1
                `).run(cid, userContent, modelContent, mirrorChat, key, mirrorUser);
            } else {
                await db.prepare(`
                    WITH del_group AS (
                        DELETE FROM memories WHERE id IN (
                            SELECT id FROM memories
                            WHERE chat_id = $1
                            ORDER BY id DESC OFFSET ${keepBeforeAppend}
                        )
                    ),
                    ins_group AS (
                        INSERT INTO memories (chat_id, user_number, role, content)
                        VALUES ($1, '', 'user', $2), ($1, '', 'model', $3)
                    )
                    SELECT 1
                `).run(cid, userContent, modelContent);
            }
            const ck = groupHistoryCacheKey(cid);
            const cached = historyCache.get(ck);
            if (cached) {
                const rows = [...cached.rows, { role: 'user', content: userContent }, { role: 'model', content: modelContent }]
                    .slice(-maxHistoryMessages);
                while (rows.length && rows[0].role !== 'user') rows.shift();
                historyCache.set(ck, { at: Date.now(), rows });
            }
            return 2;
        }
        const key = canonicalNumber(userNum);
        const aliases = aliasesFor(userNum);
        if (!key || !aliases.length) return 0;
        const aliasParams = aliases.map((_, i) => `$${i + 2}`).join(',');
        const keyParam = `$${aliases.length + 2}`;
        const userParam = `$${aliases.length + 3}`;
        const modelParam = `$${aliases.length + 4}`;
        await db.prepare(`
            WITH del_dm AS (
                DELETE FROM memories WHERE id IN (
                    SELECT id FROM memories
                    WHERE chat_id = $1 AND user_number IN (${aliasParams})
                    ORDER BY id DESC OFFSET ${keepBeforeAppend}
                )
            ),
            ins_dm AS (
                INSERT INTO memories (chat_id, user_number, role, content)
                VALUES ($1, ${keyParam}, 'user', ${userParam}),
                       ($1, ${keyParam}, 'model', ${modelParam})
            )
            SELECT 1
        `).run(cid, ...aliases, key, userContent, modelContent);
        const ck = dmHistoryCacheKey(cid, aliases);
        const cached = historyCache.get(ck);
        if (cached) {
            const rows = [...cached.rows, { role: 'user', content: userContent }, { role: 'model', content: modelContent }]
                .slice(-maxHistoryMessages);
            while (rows.length && rows[0].role !== 'user') rows.shift();
            historyCache.set(ck, { at: Date.now(), rows });
        }
        return 2;
    }

    async function saveHistory(chatId, userNum, history, options = {}) {
        const cid = String(chatId || '');
        const groupMode = Boolean(options?.isGroup) || isGroupChatId(cid);
        const trimmed = trimHistoryMessages(history, maxHistoryMessages);
        const rows = trimmed.map((item) => {
            const role = item?.role === 'model' ? 'model' : 'user';
            const content = Array.isArray(item?.parts)
                ? item.parts.map((part) => part?.text).filter(Boolean).join('\n')
                : (typeof item === 'string' ? item : '');
            return { role, content };
        });
        if (groupMode) {
            if (!cid) return 0;
            if (!rows.length) {
                await db.prepare('DELETE FROM memories WHERE chat_id = $1').run(cid);
            } else {
                let p = 1;
                const rowPlaceholders = rows.map(() => `($1, '', $${++p}, $${++p})`).join(', ');
                const params = [cid];
                for (const row of rows) params.push(row.role, row.content);
                const sql = `WITH deleted AS (DELETE FROM memories WHERE chat_id = $1) INSERT INTO memories (chat_id, user_number, role, content) VALUES ${rowPlaceholders}`;
                await db.prepare(sql).run(...params);
            }
            historyCache.set(groupHistoryCacheKey(cid), {
                at: Date.now(),
                rows: rows.filter((row) => row.content).map((row) => ({ role: row.role, content: row.content }))
            });
            return trimmed.length;
        }
        const key = canonicalNumber(userNum);
        const aliases = aliasesFor(userNum);
        if (!key || !aliases.length) return 0;
        const aliasStart = cid ? 2 : 1;
        const aliasPlaceholders = aliases.map((_, i) => `$${aliasStart + i}`).join(',');
        const scopeSql = cid
            ? `chat_id = $1 AND user_number IN (${aliasPlaceholders})`
            : `user_number IN (${aliasPlaceholders})`;
        const scopeParams = cid ? [cid, ...aliases] : [...aliases];
        if (!rows.length) {
            await db.prepare(`DELETE FROM memories WHERE ${scopeSql}`).run(...scopeParams);
        } else {
            let p = scopeParams.length;
            const rowPlaceholders = rows.map(() => `($${++p}, $${++p}, $${++p}, $${++p})`).join(', ');
            const params = [...scopeParams];
            for (const row of rows) params.push(cid, key, row.role, row.content);
            const sql = `WITH deleted AS (DELETE FROM memories WHERE ${scopeSql}) INSERT INTO memories (chat_id, user_number, role, content) VALUES ${rowPlaceholders}`;
            await db.prepare(sql).run(...params);
        }
        const cacheKey = cid ? dmHistoryCacheKey(cid, aliases) : cacheKeyFor(aliases);
        historyCache.set(cacheKey, {
            at: Date.now(),
            rows: rows.filter((row) => row.content).map((row) => ({ role: row.role, content: row.content }))
        });
        return trimmed.length;
    }

    async function getRecentMemories(userNum, limit = 6) {
        const aliases = aliasesFor(userNum);
        if (!aliases.length) return '';
        const cap = Math.max(1, Number(limit) || 6);
        const rows = await db.prepare(`
            SELECT role, content FROM memories
            WHERE user_number IN (${placeholders(aliases.length)})
              AND content IS NOT NULL AND content != ''
            ORDER BY id DESC LIMIT $${aliases.length + 1}
        `).all(...aliases, cap);
        return rows.reverse().map((row) => {
            const clean = String(row.content || '')
                .replace(/^\[Dari Grup\]\s*/i, '')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 600);
            return `${row.role === 'model' ? 'model' : 'user'}: ${clean}`;
        }).join('\n');
    }

    async function getRecentRaw(userNum, limit = 10) {
        const aliases = aliasesFor(userNum);
        if (!aliases.length) return [];
        const cap = Math.max(1, Number(limit) || 10);
        const rows = await db.prepare(`
            SELECT role, content, created_at FROM memories
            WHERE user_number IN (${placeholders(aliases.length)})
              AND content IS NOT NULL AND content != ''
            ORDER BY id DESC LIMIT $${aliases.length + 1}
        `).all(...aliases, cap);
        return rows.reverse();
    }

    async function getOwnerNotes(userNum) {
        const aliases = aliasesFor(userNum);
        if (!aliases.length) return [];
        const cacheKey = cacheKeyFor(aliases);
        const now = Date.now();
        const cached = ownerNotesCache.get(cacheKey);
        if (cached && now - cached.at < CACHE_TTL_MS) return cached.rows.map((row) => ({ ...row }));
        const rows = await db.prepare(`
            SELECT id, user_number, note, created_at FROM owner_notes
            WHERE user_number IN (${placeholders(aliases.length)})
            ORDER BY id ASC
        `).all(...aliases);
        ownerNotesCache.set(cacheKey, { at: now, rows });
        return rows.map((row) => ({ ...row }));
    }

    async function getOwnerNotesText(userNum) {
        const notes = await getOwnerNotes(userNum);
        return notes
            .map((row) => `- ${String(row.note || '').trim()}`)
            .filter((line) => line !== '-')
            .join('\n');
    }

    async function addOwnerNote(userNum, note) {
        const key = canonicalNumber(userNum);
        const text = String(note || '').trim();
        if (!key || !text) return null;
        const info = await db.prepare('INSERT INTO owner_notes (user_number, note) VALUES ($1, $2) RETURNING id').run(key, text);
        ownerNotesCache.clear();
        return { id: Number(info.lastInsertRowid), user_number: key, note: text };
    }

    async function deleteOwnerNote(noteId, targetNum = null) {
        const id = Number(noteId);
        if (!Number.isInteger(id) || id <= 0) return { ok: false, error: 'ID catatan tidak valid.' };
        const row = await db.prepare('SELECT id, user_number, note FROM owner_notes WHERE id = $1').get(id);
        if (!row) return { ok: false, error: 'Catatan owner tidak ditemukan.' };
        if (targetNum) {
            const targetAliases = new Set(aliasesFor(targetNum));
            const rowAliases = aliasesFor(row.user_number);
            if (!rowAliases.some((alias) => targetAliases.has(alias))) {
                return { ok: false, error: 'Catatan owner itu bukan milik orang tersebut.' };
            }
        }
        await db.prepare('DELETE FROM owner_notes WHERE id = $1').run(id);
        ownerNotesCache.clear();
        return { ok: true, row };
    }

    async function clearOwnerNotes(userNum) {
        const aliases = aliasesFor(userNum);
        if (!aliases.length) return 0;
        const res = await db.prepare(`DELETE FROM owner_notes WHERE user_number IN (${placeholders(aliases.length)})`).run(...aliases);
        ownerNotesCache.clear();
        return res.changes;
    }

    async function resetPersonHistory(userNum) {
        const aliases = aliasesFor(userNum);
        if (!aliases.length) return 0;
        const res = await db.prepare(`DELETE FROM memories WHERE user_number IN (${placeholders(aliases.length)})`).run(...aliases);
        historyCache.clear();
        return res.changes;
    }

    async function resetAllHistory() {
        const r1 = await db.prepare('DELETE FROM memories').run();
        const r2 = await db.prepare('DELETE FROM owner_notes').run();
        clearCache();
        return (r1.changes || 0) + (r2.changes || 0);
    }

    async function getStats(userNum) {
        const aliases = aliasesFor(userNum);
        if (!aliases.length) return { messages: 0, notes: 0 };
        const msg = await db.prepare(`SELECT COUNT(*) AS c FROM memories WHERE user_number IN (${placeholders(aliases.length)})`).get(...aliases);
        const notes = await db.prepare(`SELECT COUNT(*) AS c FROM owner_notes WHERE user_number IN (${placeholders(aliases.length)})`).get(...aliases);
        return { messages: Number(msg?.c) || 0, notes: Number(notes?.c) || 0 };
    }

    async function getOverview() {
        const map = new Map();
        const touch = (rawNum, field, count, lastAt) => {
            const num = normalizeNumber(rawNum);
            if (!num) return;
            const key = canonicalNumber(num) || num;
            if (!map.has(key)) map.set(key, { number: key, messages: 0, notes: 0, lastAt: '' });
            const item = map.get(key);
            item[field] += Number(count) || 0;
            const last = String(lastAt || '');
            if (last > item.lastAt) item.lastAt = last;
        };
        const memRows = await db.prepare(`
            SELECT user_number, COUNT(*) AS c, MAX(created_at) AS last_at
            FROM memories
            WHERE user_number IS NOT NULL AND user_number != ''
            GROUP BY user_number
        `).all();
        for (const row of memRows) {
            touch(row.user_number, 'messages', row.c, row.last_at);
        }
        const noteRows = await db.prepare(`
            SELECT user_number, COUNT(*) AS c, MAX(created_at) AS last_at
            FROM owner_notes GROUP BY user_number
        `).all();
        for (const row of noteRows) {
            touch(row.user_number, 'notes', row.c, row.last_at);
        }
        return [...map.values()].sort((a, b) => {
            const lastCmp = String(b.lastAt || '').localeCompare(String(a.lastAt || ''));
            if (lastCmp !== 0) return lastCmp;
            return (b.messages + b.notes) - (a.messages + a.notes);
        });
    }

    return {
        maxHistoryMessages,
        canonicalNumber,
        aliasesFor,
        clearCache,
        getHistory,
        saveHistory,
        appendExchange,
        getRecentMemories,
        getRecentRaw,
        getOwnerNotes,
        getOwnerNotesText,
        addOwnerNote,
        deleteOwnerNote,
        clearOwnerNotes,
        resetPersonHistory,
        resetAllHistory,
        getStats,
        getOverview
    };
}
