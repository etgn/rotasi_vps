#!/usr/bin/env node
// ===== sv_agent.js — Agent metrik read-only untuk vps-bot & vps-insta =====
// Mengirim metrik cepat (CPU/RAM/network) tiap 1 detik dan metrik lambat
// (storage/services/processes) tiap 5 detik ke sv_realtime.js via HTTPS (atau
// HTTP loopback untuk vps-bot). Tidak menulis apa pun ke host.

import fs from 'fs';
import path from 'path';
import { createCollector } from './sv_collector.js';

function argValue(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const CONFIG_PATH = argValue('--config', process.env.SV_AGENT_CONFIG || '/root/bot_wa/sv_runtime/agent_config.json');
let lastGoodCfg = null;
let configMtime = 0;
let lastLogAt = 0;
let collector = null;
let slowData = null;
let slowRunning = false;
let lastSlowAt = 0;
let posting = false;

function log(...args) {
    console.log(new Date().toISOString(), '[sv-agent]', ...args);
}

function logLimited(...args) {
    const now = Date.now();
    if (now - lastLogAt < 10000) return;
    lastLogAt = now;
    console.error(new Date().toISOString(), '[sv-agent]', ...args);
}

function normalizeConfig(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('config tidak valid');
    const agentId = String(raw.agentId || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(agentId)) throw new Error('agentId tidak valid');
    const endpoint = String(raw.endpoint || '').trim();
    if (!/^https?:\/\//i.test(endpoint)) throw new Error('endpoint tidak valid');
    let token = raw.token ? String(raw.token) : '';
    if (!token && raw.tokenFile) {
        try { token = fs.readFileSync(String(raw.tokenFile), 'utf8').trim(); } catch {}
    }
    if (!token) throw new Error('token agent belum tersedia');
    const fastIntervalMs = Math.max(500, Number(raw.fastIntervalMs) || 1000);
    const slowIntervalMs = Math.max(2000, Number(raw.slowIntervalMs) || 5000);
    const speedIntervalMs = Math.max(30000, Number(raw.speedIntervalMs) || 300000);
    const speedEnabled = raw.speedEnabled !== false;
    const postTimeoutMs = Math.max(1000, Number(raw.postTimeoutMs) || 6000);
    return { agentId, endpoint, token, fastIntervalMs, slowIntervalMs, speedIntervalMs, speedEnabled, postTimeoutMs };
}

function loadConfig(force = false) {
    let mtime = 0;
    try { mtime = fs.statSync(CONFIG_PATH).mtimeMs; } catch {}
    if (!force && lastGoodCfg && mtime && mtime === configMtime) return lastGoodCfg;
    try {
        const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        const next = normalizeConfig(parsed);
        if (!lastGoodCfg || lastGoodCfg.agentId !== next.agentId) {
            collector = createCollector({
                agentId: next.agentId,
                speedIntervalMs: next.speedIntervalMs,
                speedEnabled: next.speedEnabled,
            });
            slowData = null;
            lastSlowAt = 0;
            log('collector siap:', next.agentId, '→', next.endpoint);
        } else {
            collector.speedEnabled = next.speedEnabled;
        }
        if (!lastGoodCfg || lastGoodCfg.endpoint !== next.endpoint) {
            log('endpoint:', next.endpoint);
        }
        configMtime = mtime;
        lastGoodCfg = next;
        return next;
    } catch (err) {
        if (lastGoodCfg) {
            logLimited('gagal membaca config, pakai config terakhir:', err?.message || err);
            return lastGoodCfg;
        }
        return null;
    }
}

async function postPayload(cfg, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.postTimeoutMs);
    try {
        const res = await fetch(cfg.endpoint, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${cfg.token}`,
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            logLimited(`HTTP ${res.status} dari endpoint agent: ${text.slice(0, 120)}`);
        }
    } catch (err) {
        logLimited('gagal kirim metrik:', err?.name === 'AbortError' ? 'timeout' : (err?.message || err));
    } finally {
        clearTimeout(timer);
    }
}

async function loop() {
    const started = Date.now();
    const cfg = loadConfig();
    if (cfg && collector) {
        try {
            collector.maybeStartSpeedTest(started);
            if (!slowRunning && (!slowData || started - lastSlowAt >= cfg.slowIntervalMs)) {
                slowRunning = true;
                lastSlowAt = started;
                collector.collectSlow(started).then((data) => {
                    slowData = data;
                    slowRunning = false;
                }).catch((err) => {
                    slowRunning = false;
                    logLimited('collectSlow gagal:', err?.message || err);
                });
            }
            if (!posting) {
                posting = true;
                const fast = collector.sampleFast(started);
                const payload = { agentId: cfg.agentId, ts: started, fast, slow: slowData || null };
                postPayload(cfg, payload).finally(() => { posting = false; });
            }
        } catch (err) {
            logLimited('loop error:', err?.message || err);
        }
    }
    const elapsed = Date.now() - started;
    const delay = Math.max(200, (cfg?.fastIntervalMs || 1000) - elapsed);
    setTimeout(loop, delay);
}

function main() {
    log('mulai, config:', CONFIG_PATH);
    const initial = loadConfig(true);
    if (!initial) logLimited('config belum siap; akan dicoba ulang tiap detik');
    // Coba prime config berikutnya segera setelah file tersedia.
    setTimeout(loop, 300);
}

for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
        log('berhenti (', sig, ')');
        process.exit(0);
    });
}
process.on('unhandledRejection', (err) => logLimited('unhandledRejection:', err?.message || err));
process.on('uncaughtException', (err) => logLimited('uncaughtException:', err?.message || err));

main();
