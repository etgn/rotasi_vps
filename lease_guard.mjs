// ===== lease_guard.mjs — Heartbeat + self-fencing generik untuk node pekerja =====
// Implementasi utama (ESM murni, bisa dipakai proyek Node apa pun tanpa package.json
// type module). lease_guard.js hanya shim kompatibilitas untuk bot WhatsApp lama.
//
// Aplikasi/node hanya boleh berjalan selama lease dari supervisor masih valid.
// Heartbeat dikirim ke sv_realtime lewat tunnel HTTPS dengan token node. Jika lease
// dicabut/digantikan, atau supervisor tak terjangkau lebih dari leaseGraceMs, proses
// wajib berhenti (self-fence) agar tidak terjadi dua instance aktif bersamaan.

import fs from 'fs';

export function readNodeConfig(configPath) {
    try {
        const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (!raw || typeof raw !== 'object') return null;
        const nodeId = String(raw.nodeId || '').trim();
        const nodeToken = String(raw.nodeToken || '').trim();
        const tunnelUrl = String(raw.tunnelUrl || '').trim().replace(/\/+$/, '');
        const leaseId = String(raw.leaseId || '').trim();
        const epoch = Number(raw.epoch);
        if (!nodeId || !nodeToken || !tunnelUrl || !leaseId || !Number.isFinite(epoch)) return null;
        if (!/^https:\/\/[a-z0-9.-]+/i.test(tunnelUrl)) return null;
        return {
            nodeId,
            nodeLabel: String(raw.nodeLabel || nodeId),
            nodeToken,
            tunnelUrl,
            leaseId,
            epoch,
            heartbeatIntervalMs: Math.max(1000, Number(raw.heartbeatIntervalMs) || 5000),
            leaseGraceMs: Math.max(5000, Number(raw.leaseGraceMs) || 45000),
            appProfile: String(raw.appProfile || '').trim().slice(0, 80),
        };
    } catch {
        return null;
    }
}

export function startLeaseGuard({
    configPath,
    fetchImpl = (...args) => fetch(...args),
    logger = () => {},
    onFence = () => {},
    now = () => Date.now(),
    startupTimeoutMs = 12000,
    timer: timerImpl = { setInterval, clearInterval, setTimeout, clearTimeout },
} = {}) {
    if (!configPath) throw new Error('lease_guard: configPath wajib diisi');
    let cfg = readNodeConfig(configPath);
    let stopped = false;
    let fenced = false;
    let timer = null;
    let startedAt = now();
    let lastOkAt = 0;
    // appConnected = kesiapan aplikasi (untuk bot WA: koneksi WhatsApp).
    // Nama lama waConnected dipertahankan di API dan payload demi kompatibilitas.
    let appConnected = false;
    let appConnectedAt = 0;
    let consecutiveErrors = 0;
    let lastServerTs = 0;
    let lastError = '';
    let checking = false;
    let hasValidLease = false;
    let startupWaiters = [];

    function log(...args) {
        try { logger(new Date().toISOString(), '[lease]', ...args); } catch {}
    }

    function safeMsg(err) {
        return String(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : (err?.message || err)).slice(0, 140);
    }

    function resolveStartup(ok, reason) {
        for (const w of startupWaiters) {
            if (ok) w.resolve(); else w.reject(new Error(reason || 'lease tidak valid'));
        }
        startupWaiters = [];
    }

    function fence(reason) {
        if (fenced || stopped) return;
        fenced = true;
        stopTimer();
        log('FENCE:', reason);
        resolveStartup(false, reason);
        try { Promise.resolve(onFence(reason)).catch(() => {}); } catch {}
    }

    function stopTimer() {
        if (timer) {
            try { timerImpl.clearInterval(timer); } catch {}
            timer = null;
        }
    }

    function rebuildFromDisk() {
        const next = readNodeConfig(configPath);
        if (!next) return;
        if (!cfg) {
            cfg = next;
            return;
        }
        if (next.nodeId !== cfg.nodeId || next.leaseId !== cfg.leaseId || next.epoch !== cfg.epoch) {
            // Lease di config berubah: lease lama sudah digantikan.
            cfg = next;
            fence('config-lease-berubah');
            return;
        }
        // URL tunnel/token boleh diperbarui supervisor tanpa mengganti lease.
        cfg = next;
    }

    async function checkOnce() {
        if (stopped || fenced || checking) return;
        checking = true;
        try {
            rebuildFromDisk();
            if (!cfg) {
                lastError = 'config node belum tersedia';
                if (now() - startedAt > startupTimeoutMs) fence('config-tidak-ada');
                return;
            }
            let res;
            try {
                res = await fetchImpl(`${cfg.tunnelUrl}/internal/bot/heartbeat`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        'x-sv-internal': cfg.nodeToken,
                        'x-sv-node': cfg.nodeId,
                    },
                    body: JSON.stringify({
                        nodeId: cfg.nodeId,
                        leaseId: cfg.leaseId,
                        epoch: cfg.epoch,
                        pid: process.pid,
                        botStartedAt: startedAt,
                        appConnected,
                        appConnectedAt,
                        waConnected: appConnected,
                        waConnectedAt: appConnectedAt,
                        appProfile: cfg.appProfile || undefined,
                    }),
                    signal: AbortSignal.timeout(4000),
                });
            } catch (err) {
                consecutiveErrors += 1;
                lastError = safeMsg(err);
                if (lastOkAt && now() - lastOkAt > cfg.leaseGraceMs) {
                    fence(`heartbeat hilang ${Math.round((now() - lastOkAt) / 1000)}s (${lastError})`);
                } else if (!lastOkAt && now() - startedAt > startupTimeoutMs) {
                    fence(`tidak bisa menghubungi supervisor saat mulai (${lastError})`);
                }
                return;
            }
            const text = await res.text().catch(() => '');
            let data = null;
            try { data = text ? JSON.parse(text) : null; } catch {}
            if (!res.ok) {
                consecutiveErrors += 1;
                lastError = `HTTP ${res.status}`;
                if (res.status === 401 || res.status === 403 || res.status === 404) {
                    fence(`otorisasi heartbeat ditolak (HTTP ${res.status})`);
                    return;
                }
                if (lastOkAt && now() - lastOkAt > cfg.leaseGraceMs) fence('heartbeat gagal (grace habis)');
                else if (!lastOkAt && now() - startedAt > startupTimeoutMs) fence('heartbeat ditolak saat mulai');
                return;
            }
            if (!data || typeof data !== 'object' || data.ok !== true) {
                consecutiveErrors += 1;
                lastError = 'respons heartbeat tidak valid';
                if (lastOkAt && now() - lastOkAt > cfg.leaseGraceMs) fence('heartbeat tidak valid (grace habis)');
                return;
            }
            lastServerTs = Number(data.serverTs) || now();
            const leaseValid = data.leaseValid === true
                && String(data.leaseId || '') === cfg.leaseId
                && Number(data.epoch) === cfg.epoch;
            if (!leaseValid) {
                fence('lease dicabut/digantikan supervisor');
                return;
            }
            lastOkAt = now();
            consecutiveErrors = 0;
            lastError = '';
            if (!hasValidLease) {
                hasValidLease = true;
                log('lease valid; epoch', cfg.epoch, 'node', cfg.nodeId);
                resolveStartup(true);
            }
        } finally {
            checking = false;
        }
    }

    function start() {
        cfg = readNodeConfig(configPath);
        startedAt = now();
        const intervalMs = cfg?.heartbeatIntervalMs || 5000;
        checkOnce().catch(() => {});
        timer = timerImpl.setInterval(() => {
            const cur = readNodeConfig(configPath);
            const ms = Math.max(1000, Number(cur?.heartbeatIntervalMs) || intervalMs);
            if (timer && ms !== intervalMs && timerImpl.setInterval) {
                // interval berubah; cukup lanjut pakai timer existing (jarang)
            }
            checkOnce().catch(() => {});
        }, intervalMs);
    }

    function waitForLease(timeoutMs = startupTimeoutMs) {
        if (fenced) return Promise.reject(new Error('lease sudah dicabut'));
        if (hasValidLease && lastOkAt && now() - lastOkAt <= (cfg?.leaseGraceMs || 45000)) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const waiter = { resolve, reject };
            startupWaiters.push(waiter);
            const t = timerImpl.setTimeout(() => {
                startupWaiters = startupWaiters.filter((w) => w !== waiter);
                reject(new Error('timeout menunggu verifikasi lease'));
            }, timeoutMs);
            const origResolve = waiter.resolve;
            const origReject = waiter.reject;
            waiter.resolve = () => { try { timerImpl.clearTimeout(t); } catch {} origResolve(); };
            waiter.reject = (err) => { try { timerImpl.clearTimeout(t); } catch {} origReject(err); };
        });
    }

    function stop() {
        stopped = true;
        stopTimer();
        resolveStartup(false, 'guard dihentikan');
    }

    function setAppConnected(value, at = now()) {
        const next = !!value;
        if (next === appConnected) return;
        appConnected = next;
        if (next) appConnectedAt = at;
    }

    // Alias lama untuk bot WhatsApp.
    function setWaConnected(value, at = now()) {
        setAppConnected(value, at);
    }

    function getState() {
        return {
            nodeId: cfg?.nodeId || '',
            leaseId: cfg?.leaseId || '',
            epoch: cfg?.epoch ?? null,
            hasValidLease,
            lastOkAt,
            lastError,
            appConnected,
            appConnectedAt,
            waConnected: appConnected,
            waConnectedAt: appConnectedAt,
            consecutiveErrors,
            fenced,
            stopped,
            lastServerTs,
        };
    }

    start();

    return { waitForLease, setAppConnected, setWaConnected, stop, getState, checkOnce };
}

export default { startLeaseGuard, readNodeConfig };
