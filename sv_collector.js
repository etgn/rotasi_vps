// ===== sv_collector.js — Kolektor metrik read-only untuk agent VPS =====
// Tidak menulis apa pun ke host. Hanya membaca /proc, statfs, dan perintah
// baca-saja (systemctl list-units, docker ps, pm2 jlist).
// Dipakai oleh sv_agent.js di vps-bot (lokal) dan vps-insta (remote).

import fs from 'fs';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const PAGE_SIZE = 4096;
const MAX_PROCESSES = 8;

const r1 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10) / 10);
const r2 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 100) / 100);
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function readText(file) {
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function osPrettyName() {
    const raw = readText('/etc/os-release');
    for (const line of raw.split('\n')) {
        if (line.startsWith('PRETTY_NAME=')) {
            return line.slice('PRETTY_NAME='.length).trim().replace(/^["']|["']$/g, '');
        }
    }
    try { return `${os.type()} ${os.release()}`; } catch { return 'Linux'; }
}

function readCpuTimes() {
    const line = readText('/proc/stat').split('\n')[0];
    const vals = line.trim().split(/\s+/).slice(1, 9).map(Number);
    if (!vals.length || vals.some((v) => !Number.isFinite(v))) return null;
    const idle = (vals[3] || 0) + (vals[4] || 0);
    const total = vals.reduce((a, b) => a + b, 0);
    return { total, idle };
}

function readNetBytes() {
    let rx = 0;
    let tx = 0;
    for (const line of readText('/proc/net/dev').split('\n').slice(2)) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const iface = line.slice(0, idx).trim();
        if (!iface || iface === 'lo') continue;
        const parts = line.slice(idx + 1).trim().split(/\s+/).map(Number);
        if (Number.isFinite(parts[0])) rx += parts[0];
        if (Number.isFinite(parts[8])) tx += parts[8];
    }
    return { rx, tx };
}

function readMemInfo() {
    const info = {};
    for (const line of readText('/proc/meminfo').split('\n')) {
        const idx = line.indexOf(':');
        if (idx < 0) continue;
        const key = line.slice(0, idx);
        const val = Number(line.slice(idx + 1).trim().split(/\s+/)[0]);
        if (Number.isFinite(val)) info[key] = val * 1024;
    }
    const total = info.MemTotal || 0;
    const available = info.MemAvailable != null
        ? info.MemAvailable
        : (info.MemFree || 0) + (info.Buffers || 0) + (info.Cached || 0);
    const used = Math.max(0, total - available);
    const swapTotal = info.SwapTotal || 0;
    const swapUsed = Math.max(0, swapTotal - (info.SwapFree || 0));
    return {
        total,
        used,
        available,
        pct: total ? r1((used / total) * 100) : null,
        swapTotal,
        swapUsed,
    };
}

function procDisplayName(comm, cmd) {
    const c = String(comm || 'proses').trim() || 'proses';
    if (/^(MainThread|node|nodejs)$/i.test(c)) {
        const m = String(cmd || '').match(/(?:^|\s|\/)([^\s\/]+\.(?:m?js|cjs))(?:\s|$)/i);
        if (m) return `node ${m[1]}`.slice(0, 28);
        return 'node';
    }
    return c.slice(0, 28);
}

function listProcSnapshot() {
    const snap = new Map();
    let names = [];
    try {
        names = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
    } catch {
        return snap;
    }
    for (const pidStr of names) {
        const pid = Number(pidStr);
        if (pid === process.pid) continue; // jangan tampilkan proses agent sendiri
        try {
            const stat = fs.readFileSync(`/proc/${pidStr}/stat`, 'utf8');
            const lp = stat.lastIndexOf(')');
            const comm = stat.slice(stat.indexOf('(') + 1, lp);
            const rest = stat.slice(lp + 2).trim().split(/\s+/);
            const ticks = Number(rest[11] || 0) + Number(rest[12] || 0);
            const rss = Number(rest[21] || 0) * PAGE_SIZE;
            let cmd = '';
            try { cmd = fs.readFileSync(`/proc/${pidStr}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch {}
            if (!cmd) continue; // kernel thread
            snap.set(pid, { pid, comm, ticks, rss, cmd });
        } catch {}
    }
    return snap;
}

function readDisks() {
    const disks = [];
    try {
        const s = fs.statfsSync('/');
        const total = Number(s.blocks) * Number(s.bsize);
        const free = Number(s.bfree) * Number(s.bsize);
        const used = Math.max(0, total - free);
        disks.push({
            mount: '/',
            total,
            used,
            pct: total ? r1((used / total) * 100) : null,
        });
    } catch {}
    return disks;
}

const OPENRC_BASELINE = new Set([
    'acpid', 'binfmt', 'bootmisc', 'chronyd', 'cloud-config', 'cloud-final', 'cloud-getty', 'hwdrivers', 'mdev',
    'cloud-init', 'cloud-init-local', 'cloud-init-hotplugd', 'consolefont', 'devfs', 'dmesg',
    'fsck', 'hostname', 'hwclock', 'keymaps', 'killprocs', 'localmount', 'modules', 'mount-ro',
    'mtab', 'networking', 'procfs', 'qemu-guest-agent', 'root', 'save-keymaps',
    'save-termencoding', 'savecache', 'swap', 'sysctl', 'sysfs', 'termencoding', 'urandom',
]);

function servicePriority(name) {
    const n = name.toLowerCase();
    if (/^sv-(realtime|tunnel|agent)$/.test(n) || n === 'bot-wa') return 0;
    if (/docker|containerd|pm2|nginx|caddy|apache/.test(n)) return 1;
    if (/ssh|cron|chrony|instabox/.test(n)) return 2;
    return 3;
}

async function listSystemServices() {
    const isSystemd = fs.existsSync('/run/systemd/system');
    if (isSystemd) {
        try {
            const { stdout } = await execFileAsync('systemctl', [
                'list-units', '--type=service', '--state=running', '--no-legend', '--no-pager', '--plain',
            ], { timeout: 3000, maxBuffer: 512 * 1024 });
            const names = String(stdout).split('\n')
                .map((l) => l.trim().split(/\s+/)[0] || '')
                .filter((n) => n.endsWith('.service'))
                .map((n) => n.replace(/\.service$/, ''))
                .filter((n) => n && !['systemd-journald', 'systemd-udevd', 'dbus', 'systemd-logind', 'user@1000'].includes(n));
            const uniq = [...new Set(names)].sort((a, b) => servicePriority(a) - servicePriority(b) || a.localeCompare(b));
            return { init: 'systemd', names: uniq };
        } catch {
            return { init: 'systemd', names: [] };
        }
    }
    // OpenRC (vps-bot)
    try {
        const names = fs.readdirSync('/run/openrc/started')
            .map((n) => n.replace(/^openrc-/i, '').trim())
            .filter((n) => n && !OPENRC_BASELINE.has(n.toLowerCase()) && !n.startsWith('openrc-'));
        // nama symlink di /run/openrc/started bisa berupa nama service langsung
        const uniq = [...new Set(names)].sort((a, b) => servicePriority(a) - servicePriority(b) || a.localeCompare(b));
        return { init: 'openrc', names: uniq };
    } catch {
        return { init: 'openrc', names: [] };
    }
}

async function listDocker() {
    try {
        const { stdout } = await execFileAsync('docker', [
            'ps', '--format', '{{.Names}}|{{.Status}}|{{.Image}}',
        ], { timeout: 3000, maxBuffer: 512 * 1024 });
        const items = String(stdout).split('\n').map((l) => l.trim()).filter(Boolean).map((line) => {
            const [name = '', status = '', image = ''] = line.split('|');
            return { name: name.slice(0, 60), status: status.slice(0, 80), image: image.slice(0, 80) };
        });
        return { available: true, items };
    } catch (err) {
        return { available: false, items: [] };
    }
}

async function listPm2() {
    try {
        const { stdout } = await execFileAsync('pm2', ['jlist'], { timeout: 3000, maxBuffer: 1024 * 1024 });
        const parsed = JSON.parse(String(stdout || '[]'));
        if (!Array.isArray(parsed)) return { available: true, items: [] };
        return {
            available: true,
            items: parsed.slice(0, 20).map((p) => ({
                name: String(p?.name || 'pm2-app').slice(0, 60),
                status: String(p?.pm2_env?.status || 'unknown').slice(0, 30),
                restarts: Number(p?.pm2_env?.restart_time) || 0,
                cpu: r1(p?.monit?.cpu) ?? 0,
                memMb: r1((Number(p?.monit?.memory) || 0) / 1048576) ?? 0,
            })),
        };
    } catch (err) {
        return { available: false, items: [] };
    }
}

export function createCollector({ agentId = 'vps', speedIntervalMs = 5 * 60 * 1000, speedEnabled = true } = {}) {
    const startedAt = Date.now();
    const hostname = os.hostname();
    const osName = osPrettyName();
    const kernel = os.release();
    const cores = os.cpus()?.length || 1;

    let prevCpu = readCpuTimes();
    let prevNet = { ...readNetBytes(), ts: Date.now() };
    let prevProc = listProcSnapshot();
    let prevSlowCpu = prevCpu;
    let speedRunning = false;
    let lastSpeedAttempt = 0;
    let speedCache = null; // { dl, ul, ts, ok }

    function sampleFast(now = Date.now()) {
        const cpuT = readCpuTimes();
        let cpuPct = null;
        if (prevCpu && cpuT && cpuT.total > prevCpu.total) {
            const dTotal = cpuT.total - prevCpu.total;
            const dIdle = cpuT.idle - prevCpu.idle;
            cpuPct = clamp((1 - dIdle / dTotal) * 100, 0, 100);
        }
        if (cpuT) prevCpu = cpuT;

        const net = readNetBytes();
        let rxRateMbps = null;
        let txRateMbps = null;
        if (prevNet && now > prevNet.ts) {
            const dt = (now - prevNet.ts) / 1000;
            rxRateMbps = Math.max(0, ((net.rx - prevNet.rx) * 8) / dt / 1e6);
            txRateMbps = Math.max(0, ((net.tx - prevNet.tx) * 8) / dt / 1e6);
        }
        prevNet = { ...net, ts: now };

        return {
            ts: now,
            agentId,
            hostname,
            os: osName,
            kernel,
            cores,
            cpuPct: r1(cpuPct),
            load: (os.loadavg() || []).slice(0, 3).map((n) => r2(n) ?? 0),
            uptimeSec: Math.round(os.uptime()),
            mem: readMemInfo(),
            net: {
                rx: net.rx,
                tx: net.tx,
                rxRateMbps: r2(rxRateMbps),
                txRateMbps: r2(txRateMbps),
            },
            speed: speedCache ? { ...speedCache } : null,
            speedRunning,
        };
    }

    function collectProcesses(now = Date.now()) {
        const ps = listProcSnapshot();
        const cpuT = readCpuTimes();
        const dTotal = prevSlowCpu && cpuT ? cpuT.total - prevSlowCpu.total : 0;
        const out = [];
        for (const [pid, p] of ps) {
            const old = prevProc.get(pid);
            const dTicks = old ? Math.max(0, p.ticks - old.ticks) : 0;
            let cpu = 0;
            if (dTotal > 0 && dTicks > 0) cpu = clamp((dTicks / dTotal) * cores * 100, 0, 100 * cores);
            out.push({
                pid,
                name: procDisplayName(p.comm, p.cmd),
                cpu: r1(cpu) ?? 0,
                memMb: r1(p.rss / 1048576) ?? 0,
                cmd: p.cmd.replace(/\s+/g, ' ').slice(0, 120),
            });
        }
        prevProc = ps;
        if (cpuT) prevSlowCpu = cpuT;
        out.sort((a, b) => b.cpu - a.cpu || b.memMb - a.memMb);
        return out.slice(0, MAX_PROCESSES);
    }

    async function collectSlow(now = Date.now()) {
        const [system, docker, pm2] = await Promise.all([
            listSystemServices(),
            listDocker(),
            listPm2(),
        ]);
        const processes = collectProcesses(now);
        return {
            ts: now,
            collectedAt: now,
            uptimeSec: Math.round(os.uptime()),
            disks: readDisks(),
            services: {
                init: system.init,
                system: system.names.slice(0, 40),
                systemTotal: system.names.length,
                docker,
                pm2,
            },
            processes,
        };
    }

    async function runSpeedTest() {
        if (speedRunning) return speedCache;
        speedRunning = true;
        lastSpeedAttempt = Date.now();
        let dl = null;
        let ul = null;
        try {
            try {
                const t0 = Date.now();
                const res = await fetch('https://speed.cloudflare.com/__down?bytes=10000000', {
                    signal: AbortSignal.timeout(15000),
                });
                const buf = await res.arrayBuffer();
                const dt = (Date.now() - t0) / 1000;
                if (res.ok && buf.byteLength > 0 && dt > 0) dl = (buf.byteLength * 8) / dt / 1e6;
            } catch {}
            try {
                const body = Buffer.alloc(3_000_000, 7);
                const t0 = Date.now();
                const res = await fetch('https://speed.cloudflare.com/__up', {
                    method: 'POST',
                    body,
                    headers: { 'content-type': 'application/octet-stream' },
                    signal: AbortSignal.timeout(15000),
                });
                await res.arrayBuffer().catch(() => {});
                const dt = (Date.now() - t0) / 1000;
                if (res.ok && dt > 0) ul = (body.length * 8) / dt / 1e6;
            } catch {}
            if (dl != null || ul != null) {
                speedCache = {
                    dl: r2(dl) ?? (speedCache?.dl ?? null),
                    ul: r2(ul) ?? (speedCache?.ul ?? null),
                    ts: Date.now(),
                    ok: true,
                };
            } else if (speedCache) {
                speedCache = { ...speedCache, ok: false };
            }
        } finally {
            speedRunning = false;
        }
        return speedCache;
    }

    function maybeStartSpeedTest(now = Date.now()) {
        if (!speedEnabled || speedRunning) return;
        if (now - lastSpeedAttempt < speedIntervalMs) return;
        lastSpeedAttempt = now; // cegah dobel start saat fetch masih berjalan
        runSpeedTest().catch(() => {});
    }

    // Ambil sampel awal agar delta CPU/network/proses tersedia pada pengiriman berikutnya.
    prevCpu = readCpuTimes();
    prevNet = { ...readNetBytes(), ts: Date.now() };
    prevSlowCpu = prevCpu;
    prevProc = listProcSnapshot();

    return {
        agentId,
        startedAt,
        hostname,
        sampleFast,
        collectSlow,
        maybeStartSpeedTest,
        runSpeedTest,
        getSpeed: () => speedCache,
    };
}
