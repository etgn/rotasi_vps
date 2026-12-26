// ===== pg_db.js — PostgreSQL Wrapper (Async API kompatibel SQLite + Tunnel Wait) =====
import postgres from './src/pg/index.js';
import fs from 'fs';
import path from 'path';
import net from 'net';
import { ensurePgTunnel } from './pg_tunnel.js';

// Muat .env dari cwd tanpa dependensi npm (agar modul inti juga bisa dipakai
// profil universal tanpa `npm install dotenv`).
try {
    const text = fs.readFileSync(path.join(process.cwd(), '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m || Object.prototype.hasOwnProperty.call(process.env, m[1])) continue;
        let val = m[2].trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        } else {
            const hash = val.search(/\s+#/);
            if (hash >= 0) val = val.slice(0, hash).trim();
        }
        process.env[m[1]] = val;
    }
} catch {}

let dbInstance = null;
let sqlClient = null;

// SQL skema memori wajah (diekspor agar bisa diuji dalam transaksi rollback).
export const FACE_MEMORIES_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS face_memories (
        id BIGSERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        wa_number TEXT,
        owner_self INTEGER NOT NULL DEFAULT 0,
        face_desc TEXT,
        photo_mime TEXT NOT NULL DEFAULT 'image/jpeg',
        photo_data BYTEA NOT NULL,
        registered_by TEXT,
        source_chat_id TEXT,
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );
`;

export const FACE_MEMORIES_GUARD_SQL = `
    CREATE INDEX IF NOT EXISTS idx_face_memories_wa_number ON face_memories(wa_number);
    CREATE OR REPLACE FUNCTION prevent_face_memories_mutation() RETURNS trigger AS $$
    BEGIN
        RAISE EXCEPTION 'face_memories bersifat permanen dan tidak dapat diubah atau dihapus';
    END;
    $$ LANGUAGE plpgsql;
    DO $$
    BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_face_memories_no_update_delete' AND tgrelid = 'face_memories'::regclass) THEN
            CREATE TRIGGER trg_face_memories_no_update_delete
                BEFORE UPDATE OR DELETE ON face_memories
                FOR EACH ROW EXECUTE FUNCTION prevent_face_memories_mutation();
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_face_memories_no_truncate' AND tgrelid = 'face_memories'::regclass) THEN
            CREATE TRIGGER trg_face_memories_no_truncate
                BEFORE TRUNCATE ON face_memories
                FOR EACH STATEMENT EXECUTE FUNCTION prevent_face_memories_mutation();
        END IF;
    END;
    $$;
`;

function convertSql(sqlStr) {
    let converted = sqlStr;
    if (/^\s*insert\s+or\s+replace\s+into\b/i.test(converted)) {
        converted = converted.replace(/^\s*insert\s+or\s+replace\s+into\b/i, 'INSERT INTO');
        if (/into\s+(pending_downloads|pending_story|pending_ai_tools)\b/i.test(converted)) {
            const match = converted.match(/into\s+\w+\s*\(([^)]+)\)/i);
            if (match && match[1]) {
                const cols = match[1].split(',').map(c => c.trim());
                const updateCols = cols.filter(c => c !== 'user_number');
                const updateSet = updateCols.map(c => `${c} = EXCLUDED.${c}`).join(', ');
                if (updateSet) {
                    converted += ` ON CONFLICT (user_number) DO UPDATE SET ${updateSet}`;
                } else {
                    converted += ` ON CONFLICT (user_number) DO NOTHING`;
                }
            }
        }
    }
    let index = 0;
    return converted.replace(/\?/g, () => `$${++index}`);
}

async function waitForPort(port = 15432, host = '127.0.0.1', timeoutMs = 20000) {
    const isNode = process.env.BOT_NODE_MODE === '1' || fs.existsSync(path.join(process.cwd(), 'node_config.json'));
    if (!isNode) return true;

    ensurePgTunnel();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            await new Promise((resolve, reject) => {
                const socket = net.createConnection({ port, host }, () => {
                    socket.end();
                    resolve(true);
                });
                socket.on('error', (err) => {
                    socket.destroy();
                    reject(err);
                });
            });
            return true;
        } catch {
            await new Promise((r) => setTimeout(r, 400));
        }
    }
    throw new Error(`Timeout menunggu SSH tunnel port ${port}`);
}

export function createPgDb(connectionString = process.env.DATABASE_URL) {
    if (dbInstance) return dbInstance;

    const url = connectionString || 'postgres://botwa@127.0.0.1:5432/botwa';
    let port = 5432;
    try {
        const u = new URL(url);
        port = Number(u.port) || 5432;
    } catch {}

    let sql = null;

    function getSql() {
        if (!sql) {
            sql = postgres(url, {
                max: 10,
                idle_timeout: 300,
                connect_timeout: 10,
                onnotice: () => {}
            });
            sqlClient = sql;
        }
        return sql;
    }

    async function ensureSchema() {
        await waitForPort(port);
        const client = getSql();
        await client.unsafe(`
            CREATE TABLE IF NOT EXISTS users (
                number TEXT PRIMARY KEY,
                name TEXT,
                push_name TEXT,
                allowed INTEGER DEFAULT 0,
                ap INTEGER DEFAULT 0,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS groups (
                jid TEXT PRIMARY KEY,
                name TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS owner_groups (
                jid TEXT PRIMARY KEY,
                name TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS group_tools (
                jid TEXT PRIMARY KEY,
                name TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS memories (
                id BIGSERIAL PRIMARY KEY,
                chat_id TEXT,
                user_number TEXT,
                role TEXT,
                content TEXT,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS owner_notes (
                id BIGSERIAL PRIMARY KEY,
                user_number TEXT NOT NULL,
                note TEXT NOT NULL,
                created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            ${FACE_MEMORIES_TABLE_SQL}
            CREATE TABLE IF NOT EXISTS key_value (
                key TEXT PRIMARY KEY,
                value TEXT
            );
            CREATE TABLE IF NOT EXISTS pending_downloads (
                user_number TEXT PRIMARY KEY,
                url TEXT,
                step TEXT,
                media_type TEXT,
                send_as_doc INTEGER DEFAULT 0,
                resolution TEXT,
                file_name TEXT,
                reply_chat_id TEXT,
                ui_mode TEXT,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS pending_story (
                user_number TEXT PRIMARY KEY,
                step TEXT,
                media_path TEXT,
                source_url TEXT,
                reply_chat_id TEXT,
                source_kind TEXT,
                duration_sec REAL,
                trim_start REAL,
                trim_end REAL,
                caption TEXT,
                output_path TEXT,
                fps_choice INTEGER,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS pending_ai_tools (
                user_number TEXT PRIMARY KEY,
                tool_name TEXT,
                args_json TEXT,
                missing_json TEXT,
                chat_id TEXT,
                reply_chat_id TEXT,
                context_json TEXT,
                question TEXT,
                updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_memories_user_number ON memories(user_number);
            CREATE INDEX IF NOT EXISTS idx_memories_chat_id ON memories(chat_id);
            CREATE INDEX IF NOT EXISTS idx_owner_notes_user_number ON owner_notes(user_number);
            ${FACE_MEMORIES_GUARD_SQL}
        `);
    }

    dbInstance = {
        get sql() { return getSql(); },
        ensureSchema,
        prepare(sqlStr) {
            const converted = convertSql(sqlStr);
            const isInsert = /^\s*insert\b/i.test(sqlStr);
            let finalSql = converted;
            const hasReturning = /\breturning\b/i.test(finalSql);
            if (isInsert && !hasReturning && /into\s+(?:memories|owner_notes|face_memories)\b/i.test(sqlStr)) {
                finalSql += ' RETURNING id';
            }
            // Query berparameter memakai prepared statement (1 RTT setelah pemanasan)
            // alih-alih Parse+Describe lalu Bind+Execute (2 RTT = ~480ms via tunnel SSH).
            const execUnsafe = (args) => args.length
                ? getSql().unsafe(finalSql, args, { prepare: true })
                : getSql().unsafe(finalSql, args);
            return {
                async get(...args) {
                    await waitForPort(port);
                    const rows = await execUnsafe(args);
                    return rows[0] || undefined;
                },
                async all(...args) {
                    await waitForPort(port);
                    const rows = await execUnsafe(args);
                    return rows;
                },
                async run(...args) {
                    await waitForPort(port);
                    const res = await execUnsafe(args);
                    const changes = res.count !== undefined ? res.count : (res.length || 0);
                    let lastInsertRowid = 0;
                    if (res[0] && (res[0].id !== undefined || res[0].last_insert_rowid !== undefined)) {
                        lastInsertRowid = Number(res[0].id ?? res[0].last_insert_rowid ?? 0);
                    }
                    return { changes, lastInsertRowid };
                }
            };
        },
        async exec(sqlStr) {
            await waitForPort(port);
            await getSql().unsafe(sqlStr);
        },
        async transaction(fn) {
            return async (...args) => {
                await waitForPort(port);
                return await getSql().begin(async (tx) => {
                    const txDb = {
                        prepare(sqlStr) {
                            const converted = convertSql(sqlStr);
                            const isInsert = /^\s*insert\b/i.test(sqlStr);
                            let finalSql = converted;
                            if (isInsert && !/\breturning\b/i.test(finalSql) && /into\s+(?:memories|owner_notes|face_memories)\b/i.test(sqlStr)) {
                                finalSql += ' RETURNING id';
                            }
                            return {
                                async get(...a) {
                                    const rows = await tx.unsafe(finalSql, a);
                                    return rows[0] || undefined;
                                },
                                async all(...a) {
                                    const rows = await tx.unsafe(finalSql, a);
                                    return rows;
                                },
                                async run(...a) {
                                    const res = await tx.unsafe(finalSql, a);
                                    const changes = res.count !== undefined ? res.count : (res.length || 0);
                                    let lastInsertRowid = 0;
                                    if (res[0] && (res[0].id !== undefined || res[0].last_insert_rowid !== undefined)) {
                                        lastInsertRowid = Number(res[0].id ?? res[0].last_insert_rowid ?? 0);
                                    }
                                    return { changes, lastInsertRowid };
                                }
                            };
                        },
                        async exec(s) {
                            await tx.unsafe(s);
                        }
                    };
                    return await fn(txDb, ...args);
                });
            };
        },
        async close() {
            if (sql) {
                try { await sql.end({ timeout: 2 }); } catch {}
                sql = null;
            }
        },
        pragma() {}
    };

    return dbInstance;
}
