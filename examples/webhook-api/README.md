# Contoh: Webhook/API Node di pool cold-standby

Contoh proyek non-WhatsApp dengan healthcheck `GET /health` sehingga status
`appConnected` di heartbeat mengikuti kesehatan HTTP aplikasi.

## Isi direktori

- `server.mjs` — HTTP server stdlib: `GET /health`, `POST /webhook` (state di `data.json`).
- `package.json` — tanpa dependency eksternal.
- `app_config.json` — profil universal `generic` dengan `run.healthUrl`.

## Langkah singkat

1. Di vps-bot, salin proyek ke `/root/bot_wa_app` (atau ubah `runtime.sourceDir`):
   ```bash
   mkdir -p /root/bot_wa_app
   cp examples/webhook-api/server.mjs examples/webhook-api/package.json /root/bot_wa_app/
   cp examples/webhook-api/app_config.json /root/bot_wa/sv_runtime/app_config.json
   chmod 600 /root/bot_wa/sv_runtime/app_config.json
   ```
2. Pasang tiap node dengan profil generic:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh \
     | bash -s -- --app-profile generic --app-dir /data/home/app
   ```
3. Seed vault awal dari direktori seed (mis. `/root/seed_app` berisi `data.json` bila ingin
   state awal; `.env` opsional bila `state.requiredFiles` tidak mewajibkan):
   ```bash
   bash /root/bot_wa/scripts/seed-vault.sh /root/seed_app
   ```
   Skrip memakai `${BOT_DIR}/sv_runtime/app_config.json` secara otomatis, atau
   `--config FILE`.
4. Supervisor di vps-bot akan menyinkronkan source proyek + harness ke node,
   me-restore snapshot vault, lalu menyalakan `sv-app.service`. Saat healthcheck
   `/health` gagal melewati `waDownGraceMs`, supervisor mem-failover ke node standby.

> Jangan menaruh token/secret di `app_config.json`; gunakan `.env` proyek yang
> ikut tersimpan di snapshot terenkripsi vault.
