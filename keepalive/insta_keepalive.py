#!/usr/bin/env python3
# Keepalive pool 4 Instabox: ping semua box tiap 15 menit agar tetap aktif,
# mencatat status COOLDOWN/OFFLINE tanpa membocorkan token/kredensial.
import subprocess
import time
import datetime

HOSTS = ["vps-insta", "vps-insta-2", "vps-insta-3", "vps-insta-4"]
INTERVAL = 900
SSH_CONFIG = "/root/.ssh/config"
REMOTE_CMD = 'echo "Pinged at $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> /data/home/keepalive.log'


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(message):
    print(f"{now_iso()} {message}", flush=True)


def ping(host):
    cmd = [
        "ssh", "-F", SSH_CONFIG,
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=8",
        "-o", "StrictHostKeyChecking=no",
        "-o", "UserKnownHostsFile=/dev/null",
        "-o", "LogLevel=ERROR",
        host,
        REMOTE_CMD,
    ]
    try:
        result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=25)
        if result.returncode == 0:
            return True, ""
        detail = ((result.stderr or "") + " " + (result.stdout or "")).strip().replace("\n", " ")
        return False, detail[-280:]
    except subprocess.TimeoutExpired:
        return False, "timeout"
    except Exception as exc:
        return False, str(exc)[:280]


def main():
    log(f"keepalive pool mulai: {len(HOSTS)} host, interval {INTERVAL}s")
    while True:
        started = time.time()
        for host in HOSTS:
            ok, err = ping(host)
            if ok:
                log(f"{host} OK")
            elif "cooling it down" in err or "free plan" in err:
                log(f"{host} COOLDOWN: {err}")
            else:
                log(f"{host} OFFLINE: {err}")
        elapsed = time.time() - started
        time.sleep(max(60, INTERVAL - elapsed))


if __name__ == "__main__":
    main()
