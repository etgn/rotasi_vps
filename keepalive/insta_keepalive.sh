#!/bin/bash
# Keepalive pool 4 Instabox (fallback shell; utama via insta_keepalive.py).
while true; do
    for host in vps-insta vps-insta-2 vps-insta-3 vps-insta-4; do
        ssh -F /root/.ssh/config -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$host" \
            "echo \"Pinged at \$(date -u +%Y-%m-%dT%H:%M:%SZ)\" >> /data/home/keepalive.log" 2>/dev/null
    done
    sleep 900
done
