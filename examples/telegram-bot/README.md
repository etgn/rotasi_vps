# Contoh: Bot Telegram long-polling di pool cold-standby

Contoh proyek non-WhatsApp yang memakai profil `generic` (`sv-app.service` +
`app_runner.mjs`). Hanya memakai Python 3 standar (tanpa pip/npm).

## Isi direktori

- `bot.py` — long polling Telegram API, menyimpan `offset.json`, berhenti rapi saat SIGTERM.
- `app_config.json` — profil universal: state `.env` + `offset.json` ikut snapshot vault.
- `.env.example` — template `TELEGRAM_BOT_TOKEN` (isi di server, jangan commit).

## Langkah singkat di vps-bot

1. Salin direktori contoh ke vps-bot, mis. `/root/bot_wa_app`:
   ```bash
   mkdir -p /root/bot_wa_app
   cp examples/telegram-bot/bot.py /root/bot_wa_app/
   cp examples/telegram-bot/.env.example /root/bot_wa_app/.env
   # isi TELEGRAM_BOT_TOKEN di /root/bot_wa_app/.env (mode 600)
   ```
2. Aktifkan profil generic (pilih salah satu):
   ```bash
   # opsi A: app_config di dataDir vps-bot
   cp examples/telegram-bot/app_config.json /root/bot_wa/sv_runtime/app_config.json
   chmod 600 /root/bot_wa/sv_runtime/app_config.json
   # opsi B: environment untuk layanan supervisor
   # SV_APP_PROFILE=generic SV_APP_CONFIG=/root/bot_wa/sv_runtime/app_config.json
   ```
   Pastikan `runtime.sourceDir` di `app_config.json` menunjuk ke `/root/bot_wa_app`
   (source proyek yang disinkronkan supervisor ke node) dan `node.dir` = `/data/home/app`.
3. Pasang node dengan installer profil generic:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh \
     | bash -s -- --app-profile generic --app-dir /data/home/app
   ```
4. Seed vault awal: di vps-bot siapkan `/root/seed_bot/.env` (berisi `TELEGRAM_BOT_TOKEN=...`)
   plus state proyek lain bila perlu, lalu jalankan `scripts/seed-vault.sh` dengan
   `--config` profil generic (lihat README bagian profil universal). Supervisor akan
   restore ke node aktif dan menjalankan `sv-app.service`.

> Jangan pernah menaruh token/password/API key di `app_config.json`. Semua secret
> proyek disimpan di `.env` (masuk snapshot terenkripsi vault) atau env layanan.
