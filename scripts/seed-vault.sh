#!/usr/bin/env bash
# ===== seed-vault.sh — Bungkus direktori seed aplikasi ke vault terenkripsi di vps-bot =====
# Dijalankan di vps-bot SETELAH direktori seed berisi state proyek.
# Profil bawaan `whatsapp-bot`: seed berisi .env (node-style, DATABASE_URL port 15432)
# dan auth_info_baileys/creds.json hasil pairing WhatsApp.
# Profil universal/generic: seed berisi file state sesuai app_config.json proyek
# (mis. .env + offset.json/data.json); validasi auth/DB mengikuti profil.
#
# Pemakaian:
#   bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot
#   bash /root/bot_wa/scripts/seed-vault.sh /root/seed_app /tmp/seed.tar.gz --config /root/bot_wa/sv_runtime/app_config.json
#   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/seed-vault.sh \
#     | sudo bash -s -- /root/seed_bot
#
# Vault memakai enkripsi AES-256-GCM (kunci vault.key lokal di vps-bot, tidak
# pernah dikirim ke Instabox). File tar sementara dihapus setelah masuk vault.

set -euo pipefail

BOT_DIR="${BOT_DIR:-/root/bot_wa}"
CONFIG_FILE="${SV_APP_CONFIG:-}"
POS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --config) CONFIG_FILE="${2:-}"; shift 2 ;;
        -h|--help)
            sed -n '2,18p' "$0" 2>/dev/null || true
            exit 0 ;;
        *) POS+=("$1"); shift ;;
    esac
done
SEED_DIR="${POS[0]:-}"
TAR_OUT="${POS[1]:-}"

die() { printf 'GAGAL: %s\n' "$*" >&2; exit 1; }
log() { printf '[seed-vault] %s\n' "$*"; }

[ "$(id -u)" -eq 0 ] || die "jalankan sebagai root di vps-bot"
[ -n "$SEED_DIR" ] || die "pemakaian: seed-vault.sh <direktori-seed> [file-tar-output] [--config FILE]"
SEED_DIR="$(cd "$SEED_DIR" 2>/dev/null && pwd)" || die "direktori seed tidak ditemukan: ${POS[0]:-}"
[ -f "${BOT_DIR}/state_snapshot.mjs" ] || die "${BOT_DIR}/state_snapshot.mjs tidak ditemukan"
[ -f "${BOT_DIR}/app_profile.mjs" ] || die "${BOT_DIR}/app_profile.mjs tidak ditemukan (install vps-bot dulu)"

# Tentukan app_config efektif: --config > sv_runtime vps-bot > app_config di seed.
CONFIG_EFFECTIVE=""
if [ -n "$CONFIG_FILE" ]; then
    [ -f "$CONFIG_FILE" ] || die "file --config tidak ditemukan: $CONFIG_FILE"
    CONFIG_EFFECTIVE="$(cd "$(dirname "$CONFIG_FILE")" && pwd)/$(basename "$CONFIG_FILE")"
elif [ -f "${BOT_DIR}/sv_runtime/app_config.json" ]; then
    CONFIG_EFFECTIVE="${BOT_DIR}/sv_runtime/app_config.json"
elif [ -f "${SEED_DIR}/app_config.json" ]; then
    CONFIG_EFFECTIVE="${SEED_DIR}/app_config.json"
fi

PROFILE_JSON="$(cd "$BOT_DIR" && node --input-type=module -e '
import { loadAppProfile } from "./app_profile.mjs";
const [seedDir, dataDir, cfg] = process.argv.slice(1);
const a = loadAppProfile({ dir: seedDir, dataDir, configPath: cfg || undefined });
const usesPg = !!(a.postgres.required || (a.postgres.tables || []).length || a.state.dashboardUsers);
const req = a.state.requiredFiles || [];
console.log(JSON.stringify({
    profile: a.profile,
    authDir: a.state.authDir || "",
    requireAuthCreds: !!(a.state.authDir && a.state.requireAuthCreds),
    requireEnv: req.includes(".env"),
    usesPostgres: usesPg,
}));
' "$SEED_DIR" "$BOT_DIR/sv_runtime" "$CONFIG_EFFECTIVE")" || die "gagal memuat profil aplikasi dari ${BOT_DIR}/app_profile.mjs"
profile_flag() { node -e 'const p=JSON.parse(process.argv[1]); process.exit(p[process.argv[2]]===true?0:1)' "$PROFILE_JSON" "$1"; }
profile_val() { node -e 'const p=JSON.parse(process.argv[1]); console.log(String(p[process.argv[2]]??""))' "$PROFILE_JSON" "$1"; }
PROFILE_ID="$(profile_val profile)"
AUTH_DIR="$(profile_val authDir)"
log "profil: ${PROFILE_ID}${CONFIG_EFFECTIVE:+ (config ${CONFIG_EFFECTIVE})}"

if profile_flag requireAuthCreds; then
    [ -f "${SEED_DIR}/${AUTH_DIR}/creds.json" ] || die "${SEED_DIR}/${AUTH_DIR}/creds.json tidak ada; pairing/gunakan auth yang sesuai profil dulu"
fi

if profile_flag requireEnv || profile_flag usesPostgres; then
    [ -f "${SEED_DIR}/.env" ] || die "${SEED_DIR}/.env tidak ada (state wajib profil ${PROFILE_ID})"
fi

if profile_flag usesPostgres; then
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
fi

if [ -f "${BOT_DIR}/.env" ]; then
    # Env vps-bot (DATABASE_URL port 5432 + password) dipakai untuk membaca statistik DB saat pack.
    set -a
    # shellcheck disable=SC1091
    . "${BOT_DIR}/.env"
    set +a
fi

umask 077
if [ -z "$TAR_OUT" ]; then
    # BusyBox mktemp hanya menerima XXXXXX di akhir template.
    _tmp_base="$(mktemp /tmp/rotasi_seed_snap.XXXXXX)"
    TAR_OUT="${_tmp_base}.tar.gz"
    mv -f "$_tmp_base" "$TAR_OUT"
    chmod 600 "$TAR_OUT"
    CLEAN_TAR=1
else
    CLEAN_TAR=0
fi
cleanup() { [ "$CLEAN_TAR" = "1" ] && rm -f "$TAR_OUT"; }
trap cleanup EXIT

cd "$BOT_DIR"
log "pack snapshot dari ${SEED_DIR} ..."
PACK_ARGS=(pack --dir "$SEED_DIR" --out "$TAR_OUT" --force)
if [ -n "$CONFIG_EFFECTIVE" ]; then PACK_ARGS+=(--config "$CONFIG_EFFECTIVE"); fi
node "${BOT_DIR}/state_snapshot.mjs" "${PACK_ARGS[@]}"
log "simpan ke vault terenkripsi ..."
node "${BOT_DIR}/sv_vault_cli.js" put "$TAR_OUT" --node vps-bot --reason seed
log "verifikasi vault ..."
node "${BOT_DIR}/sv_vault_cli.js" verify
log "selesai. Supervisor akan memakai revisi vault valid terbaru untuk recovery/rotasi."
