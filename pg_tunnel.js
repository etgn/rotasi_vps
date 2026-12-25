// ===== pg_tunnel.js — Manajer SSH Local-Forward PostgreSQL (untuk Node Mode) =====
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

let tunnelProcess = null;

export function ensurePgTunnel({
    sshConfig = path.join(process.env.HOME || '/data/home', '.ssh', 'config'),
    remoteHost = 'vps-bot',
    localPort = 15432,
    remotePort = 5432,
} = {}) {
    if (tunnelProcess) return tunnelProcess;
    const isNode = process.env.BOT_NODE_MODE === '1' || fs.existsSync(path.join(process.cwd(), 'node_config.json'));
    if (!isNode) return null;

    const args = [
        '-F', sshConfig,
        '-N',
        '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        '-o', 'BatchMode=yes',
        '-o', 'ServerAliveInterval=30',
        '-o', 'ServerAliveCountMax=120',
        '-o', 'StrictHostKeyChecking=no',
        '-o', 'UserKnownHostsFile=/dev/null',
        remoteHost
    ];

    function start() {
        try {
            const child = spawn('ssh', args, { stdio: 'ignore' });
            tunnelProcess = child;
            child.on('exit', () => {
                tunnelProcess = null;
                setTimeout(start, 3000);
            });
            child.on('error', () => {
                tunnelProcess = null;
            });
            child.unref?.();
        } catch {}
    }

    start();
    process.once('exit', () => {
        try { tunnelProcess?.kill('SIGKILL'); } catch {}
    });
    return tunnelProcess;
}
