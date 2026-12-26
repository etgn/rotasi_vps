#!/usr/bin/env node
// Contoh webhook/API minimal (Node stdlib, tanpa dependency npm).
// GET /health -> 200 {ok:true} dipakai app_runner sebagai run.healthUrl.
// POST /webhook -> simpan payload ke data.json (state ikut snapshot vault).
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(DIR, 'data.json');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';

function readData() {
    try {
        const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        return raw && typeof raw === 'object' && Array.isArray(raw.events) ? raw : { events: [] };
    } catch {
        return { events: [] };
    }
}

function saveData(data) {
    const tmp = `${DATA_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, DATA_FILE);
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
    }
    if (req.method === 'POST' && url.pathname === '/webhook') {
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 256 * 1024) req.destroy();
        });
        req.on('end', () => {
            let payload = body;
            try { payload = JSON.parse(body); } catch {}
            const data = readData();
            data.events.push({ at: new Date().toISOString(), payload });
            if (data.events.length > 2000) data.events = data.events.slice(-2000);
            saveData(data);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, count: data.events.length }));
        });
        return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

server.listen(PORT, HOST, () => {
    console.log(new Date().toISOString(), `[webhook-api] listen http://${HOST}:${PORT}`);
});

function shutdown(sig) {
    console.log(new Date().toISOString(), `[webhook-api] ${sig}; berhenti`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
