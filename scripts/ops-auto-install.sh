#!/bin/sh
# ===== ops-auto-install.sh — Installer otomatis universal untuk vps-bot =====
# Dijalankan melalui opencode (atau secara manual) untuk menyiapkan seluruh
# infrastruktur rotasi_vps tanpa interaksi manual.
#
# Pemakaian (via opencode):
#   opencode --run 'sh /path/to/ops-auto-install.sh --profile generic --project-dir /root/bot_wa_app --config '{"profile":"generic","run":{"command":["python3","bot.py"]},"state":{"files":[".env","data.json"],"requiredFiles":[]}}'
#   ops-auto-install --profile whatsapp-bot --project-dir /root/bot_wa_app
#   ops-auto-install --profile generic --project-dir /root/bot_wa_app --app-config /root/bot_wa_app/app_config.json
#
# Atau jalankan manual:
#   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/ops-auto-install.sh | bash
#
# Setelah installer selesai, buka opencode dan jalankan perintah berikut:
#   1. Buat .env: opencode --run 'echo "DATABASE_URL=postgres://botwa:YOUR_PASSWORD@127.0.0.1:5432/botwa" > /root/bot_wa/sv_runtime/.env && chmod 600 /root/bot_wa/sv_runtime/.env'
#   2. Isi instabox_keys.json: (ganti ibk_xxx dengan API key Anda)
#      opencode --run 'cat > /root/bot_wa/sv_runtime/instabox_keys.json << "EOF"
# {"vps-insta":"ibk_YOUR_KEY","vps-insta-2":"ibk_YOUR_KEY2","vps-insta-3":"ibk_YOUR_KEY3","vps-insta-4":"ibk_YOUR_KEY4"}
# EOF
# chmod 600 /root/bot_wa/sv_runtime/instabox_keys.json'
#   3. Dapatkan Machine IDs:
#      node /root/bot_wa/scripts/instabox-machines.mjs   # salin output ke machine_ids.json
#   4. Set SSH users:
#      sudo bash /root/bot_wa/scripts/set-ssh-users.sh ibssh_u1 ibssh_u2 ibssh_u3 ibssh_u4
#   5. Untuk generic: salin app_config.json proyek ke /root/bot_wa/sv_runtime/app_config.json
#   6. Seed vault (WA) atau buat seed direktori:
#      mkdir -p /root/seed_bot && cp app_config.json /root/seed_bot/ && echo "DATABASE_URL=..." > /root/seed_bot/.env
#      bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot
#   7. Start supervisor:
#      rc-service sv-supervisor start
#
# NOTES:
# - Profil whatsapp-bot (default) memerlukan pairing bot WA di tahap seeding.
# - Profil generic memerlukan app_config.json dengan run.command dan state.files yang valid.
# - Semua file kredensial dibuat secara dinamis; tidak ada secret yang hardcode di repo.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

PROFILE="${1:-whatsapp-bot}"
PROJECT_DIR="${2:-/root/bot_wa_app}"
APP_CONFIG="${3:-}"

echo "[ops-auto] Profil: ${PROFILE}"
echo "[ops-auto] Direktori proyek: ${PROJECT_DIR}"

# 1. Jalankan installer vps-bot
echo "[ops-auto] Menjalankan installer vps-bot..."
if [ -f "${REPO_DIR}/install-vps-bot.sh" ]; then
    sudo bash "${REPO_DIR}/install-vps-bot.sh"
else
    curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-vps-bot.sh | sudo bash
fi

# 2. Buat direktori proyek jika generic
if [ "$PROFILE" = "generic" ]; then
    echo "[ops-auto] Membuat direktori proyek ${PROJECT_DIR}..."
    sudo mkdir -p "${PROJECT_DIR}"
    if [ -n "$APP_CONFIG" ] && [ -f "$APP_CONFIG" ]; then
        sudo cp "$APP_CONFIG" "${PROJECT_DIR}/app_config.json"
        sudo chmod 600 "${PROJECT_DIR}/app_config.json"
    fi
    # Salin contoh app_config jika tidak ada
    if [ ! -f "${PROJECT_DIR}/app_config.json" ]; then
        sudo cp "${REPO_DIR}/templates/app_config.generic.example" "${PROJECT_DIR}/app_config.json"
        sudo chmod 600 "${PROJECT_DIR}/app_config.json"
        echo "[ops-auto] Perhatian: Isi ulang app_config.json di ${PROJECT_DIR}!"
    fi
fi

# 3. Restart supervisor
echo "[ops-auto] Menyalakan supervisor..."
sudo rc-service sv-supervisor start || sudo rc-service sv-supervisor restart

echo "[ops-auto] SIAP! Lakukan langkah konfigurasi manual berikut:"
echo "  1. Isi .env: echo 'DATABASE_URL=postgres://botwa:PASS@127.0.0.1:5432/botwa' | sudo tee /root/bot_wa/sv_runtime/.env && sudo chmod 600 /root/bot_wa/sv_runtime/.env"
echo "  2. Buat instabox_keys.json di /root/bot_wa/sv_runtime/"
echo "  3. Jalankan node /root/bot_wa/scripts/instabox-machines.mjs untuk Machine IDs"
echo "  4. sudo bash /root/bot_wa/scripts/set-ssh-users.sh ibssh_u1 ibssh_u2 ibssh_u3 ibssh_u4"
echo "  5. Seed vault: bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot"
echo "  6. Pantau: tail -f /var/log/sv-supervisor.log"