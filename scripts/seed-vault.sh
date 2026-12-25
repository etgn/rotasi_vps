#!/usr/bin/env bash
# ===== seed-vault.sh — Bungkus direktori seed bot ke vault terenkripsi di vps-bot =====
# Dijalankan di vps-bot SETELAH direktori seed berisi .env (node-style, port 15432)
# dan auth_info_baileys/creds.json hasil pairing WhatsApp.
#
# Pemakaian:
#   bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot
#   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/seed-vault.sh \
#     | sudo bash -s -- /root/seed_bot
#
# Vault memakai enkripsi AES-256-GCM (kunci vault.key lokal di vps-bot, tidak
# pernah dikirim ke Instabox). File tar sementara dihapus setelah masuk vault.

set -euo pipefail

BOT_DIR="${BOT_DIR:-/root/bot_wa}"
SEED_DIR="${1:-}"
TAR_OUT="${2:-}"

die() { printf 'GAGAL: %s\n' "$*" >&2; exit 1; }
log() { printf '[seed-vault] %s\n' "$*"; }

[ "$(id -u)" -eq 0 ] || die "jalankan sebagai root di vps-bot"
[ -n "$SEED_DIR" ] || die "pemakaian: seed-vault.sh <direktori-seed> [file-tar-output]"
SEED_DIR="$(cd "$SEED_DIR" 2>/dev/null && pwd)" || die "direktori seed tidak ditemukan: ${1:-}"
[ -f "${SEED_DIR}/.env" ] || die "${SEED_DIR}/.env tidak ada (harus .env node-style dengan DATABASE_URL port 15432)"
[ -f "${SEED_DIR}/auth_info_baileys/creds.json" ] || die "${SEED_DIR}/auth_info_baileys/creds.json tidak ada; pairing WhatsApp dulu"
# .env seed WAJIB memakai tunnel node (port 15432), bukan port lokal vps-bot (5432).
node -e '
const fs = require("fs");
const text = fs.readFileSync(process.argv[1], "utf8");
const m = text.match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*["\x27]?([^"\x27\s]+)/m);
if (!m) { console.error("DATABASE_URL tidak ada di .env seed"); process.exit(1); }
let u; try { u = new URL(m[1]); } catch { console.error("DATABASE_URL di .env seed bukan URL valid"); process.exit(1); }
if (u.hostname !== "127.0.0.1" || u.port !== "15432" || u.username !== "botwa" || !u.password) {
  console.error("DATABASE_URL seed harus postgres://botwa:<password>@127.0.0.1:15432/botwa (port tunnel node), bukan port 5432");
  process.exit(1);
}
' "${SEED_DIR}/.env" || die "perbaiki ${SEED_DIR}/.env (salin dari ${BOT_DIR}/sv_runtime/node_seed.env)"
[ -f "${BOT_DIR}/state_snapshot.mjs" ] || die "${BOT_DIR}/state_snapshot.mjs tidak ditemukan"
[ -f "${BOT_DIR}/.env" ] || die "${BOT_DIR}/.env tidak ditemukan (install vps-bot dulu)"

# Env vps-bot (DATABASE_URL port 5432 + password) dipakai untuk membaca statistik DB saat pack.
set -a
# shellcheck disable=SC1091
. "${BOT_DIR}/.env"
set +a

umask 077
if [ -z "$TAR_OUT" ]; then
    TAR_OUT="$(mktemp /tmp/rotasi_seed_snap.XXXXXX.tar.gz)"
    CLEAN_TAR=1
else
    CLEAN_TAR=0
fi
cleanup() { [ "$CLEAN_TAR" = "1" ] && rm -f "$TAR_OUT"; }
trap cleanup EXIT

cd "$BOT_DIR"
log "pack snapshot dari ${SEED_DIR} ..."
node "${BOT_DIR}/state_snapshot.mjs" pack --dir "$SEED_DIR" --out "$TAR_OUT" --force
log "simpan ke vault terenkripsi ..."
node "${BOT_DIR}/sv_vault_cli.js" put "$TAR_OUT" --node vps-bot --reason seed
log "verifikasi vault ..."
node "${BOT_DIR}/sv_vault_cli.js" verify
log "selesai. Supervisor akan memakai revisi vault valid terbaru untuk recovery/rotasi."
