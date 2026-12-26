#!/usr/bin/env bash
# ===== install-vps-bot.sh — Installer vps-bot (Alpine Linux + OpenRC) =====
# Memasang seluruh bahan sistem rotasi/supervisor 4 Instabox + menjaga box:
#   - kode supervisor/vault/realtime/tunnel/agent di /root/bot_wa
#   - PostgreSQL 18 lokal (database botwa, role botwa, password dibuat di server)
#   - cloudflared (diunduh otomatis ke /root/bot_wa/bin/cloudflared)
#   - layanan OpenRC sv-realtime, sv-tunnel, sv-agent, sv-supervisor
#   - ssh_bundle (kunci node -> vps-bot) dan blok SSH vps-bot -> 4 node
# Tidak ada secret yang di-hardcode di repo; secret dibuat/diisi di server ini.
#
# Pemakaian cepat (dari internet):
#   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-vps-bot.sh | sudo bash
#
# Opsi (bisa lewat env atau argumen):
#   --instabox-keys-file FILE   file JSON { "<node>": "<api-key>" } untuk disalin ke sv_runtime/instabox_keys.json
#   --machine-ids-file FILE     file JSON { "<node>": "<machine-id>" } untuk disalin ke sv_runtime/machine_ids.json
#   --vps-bot-host HOST         IP/hostname publik vps-bot untuk config tunnel node (default deteksi otomatis)
#   --vps-bot-port PORT         port SSH vps-bot (default deteksi sshd/22)
#   --insta-ssh-host HOST       hostname gateway SSH Instabox (default ssh.instabox.sh)
#   --insta-ssh-port PORT       port gateway SSH Instabox (default 2222)
#   --insta-users u1,u2,u3,u4   user ibssh_... untuk vps-insta, vps-insta-2, vps-insta-3, vps-insta-4
#   --app-config FILE           salin app_config.json (profil universal, tanpa secret!) ke sv_runtime/app_config.json
#   --force-cloudflared         unduh ulang cloudflared
#   --skip-packages             lewati apk add
#   --skip-start                jangan start/restart layanan OpenRC
#   --help
# Env: ROTASI_SRC_DIR (pakai checkout lokal), ROTASI_TARBALL_URL, ROTASI_REPO, ROTASI_BRANCH,
#      VPS_INSTA_1_USER..VPS_INSTA_4_USER

set -euo pipefail

REPO="${ROTASI_REPO:-etgn/rotasi_vps}"
BRANCH="${ROTASI_BRANCH:-main}"
TARBALL_URL="${ROTASI_TARBALL_URL:-https://codeload.github.com/${REPO}/tar.gz/refs/heads/${BRANCH}}"
BOT_DIR="/root/bot_wa"
DATA_DIR="${BOT_DIR}/sv_runtime"
SSH_DIR="/root/.ssh"
SSH_CONFIG="${SSH_DIR}/config"
BUNDLE_DIR="${BOT_DIR}/ssh_bundle"
OPENRC_DIR="/etc/init.d"

INSTABOX_KEYS_FILE="${INSTABOX_KEYS_FILE:-}"
MACHINE_IDS_FILE="${MACHINE_IDS_FILE:-}"
VPS_BOT_HOST="${VPS_BOT_HOST:-}"
VPS_BOT_PORT="${VPS_BOT_PORT:-}"
INSTA_SSH_HOST="${INSTABOX_SSH_HOST:-ssh.instabox.sh}"
INSTA_SSH_PORT="${INSTABOX_SSH_PORT:-2222}"
INSTA_USERS_CSV="${INSTA_USERS:-}"
INSTA_USER_1="${VPS_INSTA_1_USER:-}"
INSTA_USER_2="${VPS_INSTA_2_USER:-}"
INSTA_USER_3="${VPS_INSTA_3_USER:-}"
INSTA_USER_4="${VPS_INSTA_4_USER:-}"
APP_CONFIG_FILE="${APP_CONFIG_FILE:-}"
FORCE_CF=0
SKIP_PACKAGES=0
SKIP_START=0
TMP_SRC=""

log()  { printf '[install-vps-bot] %s\n' "$*"; }
warn() { printf '[install-vps-bot] PERINGATAN: %s\n' "$*" >&2; }
die()  { printf '[install-vps-bot] GAGAL: %s\n' "$*" >&2; exit 1; }

usage() {
    awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0" 2>/dev/null || true
}

cleanup() {
    if [ -n "$TMP_SRC" ] && [ -d "$TMP_SRC" ]; then rm -rf "$TMP_SRC"; fi
}
trap cleanup EXIT

while [ $# -gt 0 ]; do
    case "$1" in
        --instabox-keys-file) INSTABOX_KEYS_FILE="${2:-}"; shift 2 ;;
        --machine-ids-file)   MACHINE_IDS_FILE="${2:-}"; shift 2 ;;
        --vps-bot-host)       VPS_BOT_HOST="${2:-}"; shift 2 ;;
        --vps-bot-port)       VPS_BOT_PORT="${2:-}"; shift 2 ;;
        --insta-ssh-host)     INSTA_SSH_HOST="${2:-}"; shift 2 ;;
        --insta-ssh-port)     INSTA_SSH_PORT="${2:-}"; shift 2 ;;
        --insta-users)        INSTA_USERS_CSV="${2:-}"; shift 2 ;;
        --app-config)         APP_CONFIG_FILE="${2:-}"; shift 2 ;;
        --force-cloudflared)  FORCE_CF=1; shift ;;
        --skip-packages)      SKIP_PACKAGES=1; shift ;;
        --skip-start)         SKIP_START=1; shift ;;
        -h|--help)            usage; exit 0 ;;
        *) die "argumen tidak dikenal: $1 (pakai --help)" ;;
    esac
done

[ "$(id -u)" -eq 0 ] || die "jalankan sebagai root (sudo bash ...)"
[ -f /etc/alpine-release ] || die "installer vps-bot ini untuk Alpine Linux + OpenRC. Untuk distro lain lihat docs/OPERASIONAL.md."
command -v apk >/dev/null 2>&1 || die "apk tidak ditemukan"

# ----- 1. Ambil sumber repo (lokal atau tarball GitHub) -----
SRC_DIR="${ROTASI_SRC_DIR:-}"
if [ -n "$SRC_DIR" ] && [ ! -f "$SRC_DIR/cold_supervisor.js" ]; then
    die "ROTASI_SRC_DIR tidak berisi cold_supervisor.js: $SRC_DIR"
fi
if [ -z "$SRC_DIR" ]; then
    self_path="${BASH_SOURCE[0]:-}"
    if [ -n "$self_path" ] && [ -f "$self_path" ]; then
        cand="$(cd "$(dirname "$self_path")/.." 2>/dev/null && pwd || true)"
        if [ -n "$cand" ] && [ -f "$cand/cold_supervisor.js" ]; then SRC_DIR="$cand"; fi
    fi
fi
if [ -z "$SRC_DIR" ]; then
    command -v curl >/dev/null 2>&1 || die "curl belum ada"
    TMP_SRC="$(mktemp -d /tmp/rotasi_vps_src.XXXXXX)"
    log "mengunduh sumber ${REPO}@${BRANCH} ..."
    curl -fsSL --retry 3 --connect-timeout 20 -o "$TMP_SRC/repo.tar.gz" "$TARBALL_URL" || die "gagal mengunduh $TARBALL_URL"
    tar -xzf "$TMP_SRC/repo.tar.gz" -C "$TMP_SRC" || die "gagal mengekstrak tarball repo"
    SRC_DIR="$(find "$TMP_SRC" -maxdepth 2 -type f -name cold_supervisor.js | head -n1 | xargs -r dirname)"
    [ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/cold_supervisor.js" ] || die "struktur tarball repo tidak dikenali"
fi
log "sumber repo: $SRC_DIR"

# ----- 2. Paket Alpine -----
if [ "$SKIP_PACKAGES" != "1" ]; then
    log "memasang paket Alpine (nodejs npm openssh postgresql18 cloudflared perlu curl/tar) ..."
    apk add --no-cache \
        bash nodejs npm \
        openssh openssh-client openssh-keygen \
        curl tar gzip xz ca-certificates \
        python3 build-base linux-headers \
        postgresql18 postgresql18-client postgresql18-contrib \
        postgresql-common postgresql-common-openrc postgresql18-openrc \
        >/dev/null || die "apk add gagal"
fi
command -v node >/dev/null 2>&1 || die "node tidak ditemukan setelah apk add"
command -v ssh-keygen >/dev/null 2>&1 || die "ssh-keygen tidak ditemukan"
command -v psql >/dev/null 2>&1 || die "psql tidak ditemukan (postgresql18-client)"

# ----- 3. Salin kode sistem ke /root/bot_wa -----
log "menyalin kode ke ${BOT_DIR} ..."
umask 077
mkdir -p "$BOT_DIR/src/pg" "$DATA_DIR" "$BUNDLE_DIR" "${BOT_DIR}/bin"
chmod 700 "$BOT_DIR" "$DATA_DIR" "$BUNDLE_DIR" "${BOT_DIR}/bin"
put_file() {
    local rel="$1" mode="${2:-600}"
    [ -f "$SRC_DIR/$rel" ] || die "file repo hilang: $rel"
    cp -f "$SRC_DIR/$rel" "$BOT_DIR/$rel"
    chmod "$mode" "$BOT_DIR/$rel"
}
ROOT_FILES="
cold_supervisor.js
sv_instabox_api.js
sv_vault.js
sv_vault_cli.js
sv_tunnel.js
sv_realtime.js
sv_dashboard.html
sv_users.js
sv_agent.js
sv_collector.js
app_profile.mjs
app_runner.mjs
lease_guard.mjs
index.js
sv_tools.js
gemini_pool.js
memory_store.js
face_memory.js
vps_status.js
insta_pool.js
lease_guard.js
pg_db.js
pg_tunnel.js
state_snapshot.mjs
snapshot_transfer.mjs
opencode-web.service
package.json
package-lock.json
"
for f in $ROOT_FILES; do put_file "$f" 600; done
put_file "src/rich.js" 600
for f in build cf connection diagnostics errors index large pool protocol query result socket startup subscribe types; do
    put_file "src/pg/${f}.js" 600
done

# Template app_config universal (tanpa secret; isi manual di server).
mkdir -p "${BOT_DIR}/templates"
chmod 700 "${BOT_DIR}/templates"
for tpl in app_config.generic.example instabox_keys.json.example machine_ids.json.example; do
    if [ -f "$SRC_DIR/templates/$tpl" ]; then
        cp -f "$SRC_DIR/templates/$tpl" "${BOT_DIR}/templates/$tpl"
        chmod 600 "${BOT_DIR}/templates/$tpl"
    fi
done

# Node runtime dependency npm (dibutuhkan untuk seeding/validasi & fallback sinkronisasi supervisor)
log "npm ci di ${BOT_DIR} (butuh jaringan) ..."
( cd "$BOT_DIR" && npm ci --omit=dev --no-audit --no-fund >/dev/null ) || die "npm ci gagal di ${BOT_DIR}"

# Helper operasional di vps-bot (/root/bot_wa/scripts)
mkdir -p "${BOT_DIR}/scripts"
chmod 700 "${BOT_DIR}/scripts"
for f in seed-vault.sh set-ssh-users.sh pair-whatsapp.mjs; do
    cp -f "$SRC_DIR/scripts/$f" "${BOT_DIR}/scripts/$f"
    chmod 700 "${BOT_DIR}/scripts/$f"
done
cp -f "$SRC_DIR/scripts/instabox-machines.mjs" "${BOT_DIR}/scripts/instabox-machines.mjs"
chmod 600 "${BOT_DIR}/scripts/instabox-machines.mjs"

# Keepalive opsional (tidak di-enable default; supervisor sudah menjaga pool via API)
cp -f "$SRC_DIR/keepalive/insta_keepalive.py" /root/insta_keepalive.py
cp -f "$SRC_DIR/keepalive/insta_keepalive.sh" /root/insta_keepalive.sh
chmod 755 /root/insta_keepalive.py /root/insta_keepalive.sh

# ----- 4. cloudflared -----
CF_BIN="${BOT_DIR}/bin/cloudflared"
if [ "$FORCE_CF" = "1" ] || [ ! -x "$CF_BIN" ]; then
    case "$(uname -m)" in
        x86_64|amd64) CF_ARCH="amd64" ;;
        aarch64|arm64) CF_ARCH="arm64" ;;
        armv7l) CF_ARCH="arm" ;;
        *) die "arsitektur $(uname -m) tidak didukung unduhan cloudflared otomatis" ;;
    esac
    CF_URL="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CF_ARCH}"
    log "mengunduh cloudflared (${CF_ARCH}) ..."
    curl -fsSL --retry 3 --connect-timeout 20 -o "${CF_BIN}.tmp" "$CF_URL" || die "gagal mengunduh cloudflared dari $CF_URL"
    chmod 700 "${CF_BIN}.tmp"
    mv -f "${CF_BIN}.tmp" "$CF_BIN"
fi
chmod 700 "$CF_BIN"
"$CF_BIN" --version >/dev/null 2>&1 || die "cloudflared tidak bisa dijalankan"

# ----- 5. Layanan OpenRC -----
log "memasang init script OpenRC ..."
for svc in sv-realtime sv-tunnel sv-agent sv-supervisor insta-keepalive; do
    cp -f "$SRC_DIR/services/openrc/${svc}" "${OPENRC_DIR}/${svc}"
    chmod 755 "${OPENRC_DIR}/${svc}"
done
rc-update add sv-realtime default >/dev/null 2>&1 || true
rc-update add sv-tunnel default >/dev/null 2>&1 || true
rc-update add sv-agent default >/dev/null 2>&1 || true
rc-update add sv-supervisor default >/dev/null 2>&1 || true

# ----- 6. PostgreSQL 18 lokal -----
log "menyiapkan PostgreSQL 18 ..."
PG_DATA="/var/lib/postgresql/18/data"
PG_CONF_DIR="/etc/postgresql18"
if [ ! -d "$PG_DATA/base" ]; then
    rc-service postgresql setup || die "rc-service postgresql setup gagal"
fi
rc-update add postgresql default >/dev/null 2>&1 || true
rc-service postgresql start >/dev/null 2>&1 || true
for ((_i=1; _i<=30; _i++)); do
    pg_isready -h /run/postgresql -q && break
    sleep 1
done
pg_isready -h /run/postgresql -q || die "PostgreSQL tidak siap"

# Password DB: pakai yang sudah ada di .env (jika valid), atau buat baru di server.
DB_PASSWORD=""
if [ -f "${BOT_DIR}/.env" ]; then
    existing_url="$(grep -E '^DATABASE_URL=' "${BOT_DIR}/.env" | tail -n1 | cut -d= -f2- | tr -d "\"'" || true)"
    cand_pw="$(printf '%s' "$existing_url" | sed -nE 's#^postgres(ql)?://botwa:([^@]*)@.*#\2#p')"
    if printf '%s' "$cand_pw" | grep -qE '^[A-Za-z0-9_-]{24,}$' && ! printf '%s' "$cand_pw" | grep -qiE 'GANTI|ISI_|CHANGEME|PASSWORD'; then DB_PASSWORD="$cand_pw"; fi
fi
if [ -z "$DB_PASSWORD" ]; then
    DB_PASSWORD="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))')"
fi
[ -n "$DB_PASSWORD" ] || die "gagal membuat password DB"

pg_su() { su -s /bin/sh postgres -c "$1"; }
role_exists="$(pg_su "psql -tAc \"SELECT 1 FROM pg_roles WHERE rolname='botwa'\"")"
if [ "$role_exists" = "1" ]; then
    pg_su "psql -v ON_ERROR_STOP=1 -c \"ALTER ROLE botwa WITH LOGIN PASSWORD '${DB_PASSWORD}'\"" >/dev/null || die "gagal update role botwa"
else
    pg_su "psql -v ON_ERROR_STOP=1 -c \"CREATE ROLE botwa LOGIN PASSWORD '${DB_PASSWORD}'\"" >/dev/null || die "gagal membuat role botwa"
fi
db_exists="$(pg_su "psql -tAc \"SELECT 1 FROM pg_database WHERE datname='botwa'\"")"
if [ "$db_exists" != "1" ]; then
    pg_su "psql -v ON_ERROR_STOP=1 -c \"CREATE DATABASE botwa OWNER botwa\"" >/dev/null || die "gagal membuat database botwa"
fi

# Batasi akses: hanya botwa@localhost via TCP (node masuk lewat tunnel SSH), admin via peer lokal.
HBA_FILE="${PG_CONF_DIR}/pg_hba.conf"
NEW_HBA="# BOT_WA_CENTRAL_PG pg_hba.conf (dibuat installer rotasi_vps)
# Akses hanya lokal vps-bot: botwa via TCP loopback; node Instabox lewat SSH tunnel.
local   all             postgres                                peer
local   all             all                                     reject
host    botwa           botwa           127.0.0.1/32            scram-sha-256
host    botwa           botwa           ::1/128                 scram-sha-256
host    all             all             all                     reject
"
PG_CHANGED=0
if [ "$(cat "$HBA_FILE" 2>/dev/null || true)" != "$NEW_HBA" ]; then
    printf '%s' "$NEW_HBA" > "$HBA_FILE"
    chown postgres:postgres "$HBA_FILE"
    chmod 600 "$HBA_FILE"
    PG_CHANGED=1
fi
if ! grep -qE "^[[:space:]]*listen_addresses[[:space:]]*=[[:space:]]*'localhost'" "$PG_CONF_DIR/postgresql.conf" 2>/dev/null; then
    printf "\nlisten_addresses = 'localhost'\n" >> "$PG_CONF_DIR/postgresql.conf"
    PG_CHANGED=1
fi
if ! grep -qE "^[[:space:]]*port[[:space:]]*=[[:space:]]*5432([[:space:]]|$)" "$PG_CONF_DIR/postgresql.conf" 2>/dev/null; then
    printf "port = 5432\n" >> "$PG_CONF_DIR/postgresql.conf"
    PG_CHANGED=1
fi
if [ "$PG_CHANGED" = "1" ]; then
    rc-service postgresql restart >/dev/null 2>&1 || die "PostgreSQL gagal restart setelah ubah config"
fi
for ((_i=1; _i<=30; _i++)); do pg_isready -h 127.0.0.1 -p 5432 -q && break; sleep 1; done
PGPASSWORD="$DB_PASSWORD" psql -h 127.0.0.1 -p 5432 -U botwa -d botwa -tAc "SELECT 1" >/dev/null 2>&1 || die "koneksi PostgreSQL botwa@127.0.0.1:5432 gagal"
log "PostgreSQL siap: database botwa, role botwa (password tersimpan di .env mode 600)"

# ----- 6b. app_config.json opsional (profil universal / generic) -----
if [ -n "$APP_CONFIG_FILE" ]; then
    [ -f "$APP_CONFIG_FILE" ] || die "file --app-config tidak ditemukan: $APP_CONFIG_FILE"
    node -e 'const fs=require("fs");const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!o||typeof o!=="object"||Array.isArray(o))throw new Error("harus objek JSON");' "$APP_CONFIG_FILE" || die "format --app-config tidak valid"
    cp -f "$APP_CONFIG_FILE" "${DATA_DIR}/app_config.json"
    chmod 600 "${DATA_DIR}/app_config.json"
    log "app_config.json disalin ke ${DATA_DIR}/app_config.json (pastikan tanpa secret; gunakan .env)"
else
    log "profil bawaan dipakai (whatsapp-bot) bila ${DATA_DIR}/app_config.json belum ada"
fi

# ----- 7. File .env dan konfigurasi runtime -----
if [ ! -f "${BOT_DIR}/.env" ]; then
    cat > "${BOT_DIR}/.env" <<EOF
# .env vps-bot — diisi manual (GEMINI_API_KEY) di server. JANGAN commit.
GEMINI_API_KEY=
GEMINI_API_KEY_2=
GEMINI_API_KEY_3=
OWNER_NUMBER=6283853162123
DATABASE_URL=postgres://botwa:${DB_PASSWORD}@127.0.0.1:5432/botwa
EOF
else
    tmp_env="$(mktemp)"
    grep -vE '^DATABASE_URL=' "${BOT_DIR}/.env" > "$tmp_env" || true
    printf 'DATABASE_URL=postgres://botwa:%s@127.0.0.1:5432/botwa\n' "$DB_PASSWORD" >> "$tmp_env"
    cat "$tmp_env" > "${BOT_DIR}/.env"
    rm -f "$tmp_env"
fi
chmod 600 "${BOT_DIR}/.env"

# Helper server-local untuk bootstrap node (berisi kredensial DB nyata; mode 600; jangan commit).
cat > "${DATA_DIR}/node_seed.env" <<EOF
# Salin ke /root/seed_bot/.env di vps-bot saat seeding vault (atau /data/home/bot_wa/.env saat seed di node).
# Berisi kredensial DB nyata (mode 600). JANGAN commit / bagikan.
GEMINI_API_KEY=
GEMINI_API_KEY_2=
GEMINI_API_KEY_3=
OWNER_NUMBER=6283853162123
DATABASE_URL=postgres://botwa:${DB_PASSWORD}@127.0.0.1:15432/botwa
EOF
chmod 600 "${DATA_DIR}/node_seed.env"

# instabox_keys.json
KEYS_DST="${DATA_DIR}/instabox_keys.json"
if [ -n "$INSTABOX_KEYS_FILE" ]; then
    [ -f "$INSTABOX_KEYS_FILE" ] || die "file --instabox-keys-file tidak ditemukan: $INSTABOX_KEYS_FILE"
    node -e 'const fs=require("fs");const p=process.argv[1];const o=JSON.parse(fs.readFileSync(p,"utf8"));if(!o||typeof o!=="object"||Array.isArray(o))throw new Error("harus objek JSON");' "$INSTABOX_KEYS_FILE" || die "format instabox_keys tidak valid"
    cp -f "$INSTABOX_KEYS_FILE" "$KEYS_DST"
    chmod 600 "$KEYS_DST"
elif [ ! -f "$KEYS_DST" ]; then
    cp -f "$SRC_DIR/templates/instabox_keys.json.example" "$KEYS_DST"
    chmod 600 "$KEYS_DST"
fi
chmod 600 "$KEYS_DST"

# machine_ids.json
IDS_DST="${DATA_DIR}/machine_ids.json"
if [ -n "$MACHINE_IDS_FILE" ]; then
    [ -f "$MACHINE_IDS_FILE" ] || die "file --machine-ids-file tidak ditemukan: $MACHINE_IDS_FILE"
    node -e 'const fs=require("fs");const p=process.argv[1];const o=JSON.parse(fs.readFileSync(p,"utf8"));if(!o||typeof o!=="object"||Array.isArray(o))throw new Error("harus objek JSON");' "$MACHINE_IDS_FILE" || die "format machine_ids tidak valid"
    cp -f "$MACHINE_IDS_FILE" "$IDS_DST"
    chmod 600 "$IDS_DST"
elif [ ! -f "$IDS_DST" ]; then
    cp -f "$SRC_DIR/templates/machine_ids.json.example" "$IDS_DST"
    chmod 600 "$IDS_DST"
fi
chmod 600 "$IDS_DST"

MISSING_KEYS="$(node -e 'const fs=require("fs");const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(["vps-insta","vps-insta-2","vps-insta-3","vps-insta-4"].filter(k=>typeof o[k]!=="string"||o[k].trim().length<16).join(","))' "$KEYS_DST")"
MISSING_IDS="$(node -e 'const fs=require("fs");const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));console.log(["vps-insta","vps-insta-2","vps-insta-3","vps-insta-4"].filter(k=>typeof o[k]!=="string"||!o[k].trim()).join(","))' "$IDS_DST")"

# ----- 8. SSH bundle (node -> vps-bot) + authorized_keys -----
log "menyiapkan ssh_bundle dan kunci akses node ..."
mkdir -p "$SSH_DIR"
chmod 700 "$SSH_DIR"
chmod 700 "$BUNDLE_DIR"
BUNDLE_KEY="${BUNDLE_DIR}/id_ed25519"
if [ ! -f "$BUNDLE_KEY" ]; then
    rm -f "$BUNDLE_KEY" "${BUNDLE_KEY}.pub"
    ssh-keygen -q -t ed25519 -N "" -C "rotasi-vps-node-bundle" -f "$BUNDLE_KEY"
fi
[ -f "${BUNDLE_KEY}.pub" ] || ssh-keygen -y -f "$BUNDLE_KEY" > "${BUNDLE_KEY}.pub"
chmod 600 "$BUNDLE_KEY" "${BUNDLE_KEY}.pub" 2>/dev/null || true
chmod 600 "$BUNDLE_KEY"
BUNDLE_PUB="$(cat "${BUNDLE_KEY}.pub")"
touch "${SSH_DIR}/authorized_keys"
chmod 600 "${SSH_DIR}/authorized_keys"
if ! grep -qxF "$BUNDLE_PUB" "${SSH_DIR}/authorized_keys"; then
    printf '%s\n' "$BUNDLE_PUB" >> "${SSH_DIR}/authorized_keys"
fi
SSHD_EFFECTIVE="$(sshd -T 2>/dev/null || true)"
if printf '%s\n' "$SSHD_EFFECTIVE" | grep -qiE '^permitrootlogin[[:space:]]+no$'; then
    warn "sshd menolak login root. Node tidak akan bisa tunnel ke vps-bot sampai PermitRootLogin prohibit-password/yes diaktifkan."
fi
if printf '%s\n' "$SSHD_EFFECTIVE" | grep -qiE '^pubkeyauthentication[[:space:]]+no$'; then
    warn "sshd menonaktifkan PubkeyAuthentication. Aktifkan agar node bisa tunnel ke vps-bot."
fi

if [ -z "$VPS_BOT_HOST" ]; then
    VPS_BOT_HOST="$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
fi
if [ -z "$VPS_BOT_HOST" ]; then
    VPS_BOT_HOST="$(hostname -f 2>/dev/null || hostname 2>/dev/null || true)"
fi
if [ -z "$VPS_BOT_HOST" ]; then
    VPS_BOT_HOST="GANTI_IP_VPS_BOT"
    warn "host vps-bot tidak terdeteksi otomatis; isi manual di ${BUNDLE_DIR}/config"
fi
if [ -z "$VPS_BOT_PORT" ]; then
    VPS_BOT_PORT="$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}' || true)"
fi
VPS_BOT_PORT="${VPS_BOT_PORT:-22}"
printf '%s' "$VPS_BOT_PORT" | grep -qE '^[0-9]+$' || die "port vps-bot tidak valid: $VPS_BOT_PORT"

sed -e "s#{{VPS_BOT_HOST}}#${VPS_BOT_HOST}#g" -e "s#{{VPS_BOT_PORT}}#${VPS_BOT_PORT}#g" \
    "$SRC_DIR/templates/ssh_bundle_config.template" > "${BUNDLE_DIR}/config.tmp"
chmod 600 "${BUNDLE_DIR}/config.tmp"
mv -f "${BUNDLE_DIR}/config.tmp" "${BUNDLE_DIR}/config"

if [ ! -f "${BUNDLE_DIR}/known_hosts" ]; then
    umask 077
    if [ "$VPS_BOT_PORT" = "22" ]; then
        ssh-keyscan -T 8 "$VPS_BOT_HOST" > "${BUNDLE_DIR}/known_hosts" 2>/dev/null || true
    else
        ssh-keyscan -T 8 -p "$VPS_BOT_PORT" "$VPS_BOT_HOST" > "${BUNDLE_DIR}/known_hosts" 2>/dev/null || true
    fi
    umask 022
fi
touch "${BUNDLE_DIR}/known_hosts"
chmod 600 "${BUNDLE_DIR}/known_hosts"

# ----- 9. Blok SSH vps-bot -> 4 node Instabox -----
log "menyiapkan kunci SSH vps-bot -> 4 node ..."
if [ -n "$INSTA_USERS_CSV" ]; then
    IFS=',' read -r INSTA_USER_1 INSTA_USER_2 INSTA_USER_3 INSTA_USER_4 <<< "$INSTA_USERS_CSV" || true
fi
NODE_KEYS=("${SSH_DIR}/rotasi_insta_1" "${SSH_DIR}/rotasi_insta_2" "${SSH_DIR}/rotasi_insta_3" "${SSH_DIR}/rotasi_insta_4")
for i in 1 2 3 4; do
    k="${NODE_KEYS[$((i-1))]}"
    if [ ! -f "$k" ]; then
        rm -f "$k" "${k}.pub"
        ssh-keygen -q -t ed25519 -N "" -C "rotasi-vps-insta-${i}" -f "$k"
    fi
    [ -f "${k}.pub" ] || ssh-keygen -y -f "$k" > "${k}.pub"
    chmod 600 "$k"
    chmod 644 "${k}.pub"
done

# Pertahankan User yang sudah ada di blok lama bila argumen tidak diberikan.
old_users="$(awk '/^# >>> rotasi_vps nodes >>>$/{f=1;next} /^# <<< rotasi_vps nodes <<<$/{f=0} f && /^[[:space:]]*User /{print $2}' "$SSH_CONFIG" 2>/dev/null || true)"
mapfile -t OLD_USERS < <(printf '%s\n' "$old_users")
pick_user() {
    local idx="$1" given="$2"
    if [ -n "$given" ] && [ "$given" != "GANTI_USER_IBSSH_NODE_${idx}" ] && [ "$given" != "-" ]; then
        printf '%s' "$given"; return
    fi
    local old="${OLD_USERS[$((idx-1))]:-}"
    if [ -n "$old" ] && [ "$old" != "GANTI_USER_IBSSH_NODE_${idx}" ]; then
        printf '%s' "$old"; return
    fi
    printf 'GANTI_USER_IBSSH_NODE_%s' "$idx"
}
U1="$(pick_user 1 "${INSTA_USER_1:-}")"
U2="$(pick_user 2 "${INSTA_USER_2:-}")"
U3="$(pick_user 3 "${INSTA_USER_3:-}")"
U4="$(pick_user 4 "${INSTA_USER_4:-}")"
for u in "$U1" "$U2" "$U3" "$U4" "$INSTA_SSH_HOST" "$INSTA_SSH_PORT"; do
    printf '%s' "$u" | grep -qE '^[A-Za-z0-9._-]+$' || die "nilai SSH tidak valid: $u"
done

build_block() {
    local host="$1" user="$2" key="$3"
    cat <<EOF

Host ${host}
    HostName ${INSTA_SSH_HOST}
    User ${user}
    Port ${INSTA_SSH_PORT}
    IdentityFile ${key}
    IdentitiesOnly yes
    ServerAliveInterval 30
    ServerAliveCountMax 120
    TCPKeepAlive yes
EOF
}
BLOCK="# >>> rotasi_vps nodes >>>"
BLOCK+="$(build_block 'vps-insta' "$U1" "${NODE_KEYS[0]}")"
BLOCK+="$(build_block 'vps-insta-2' "$U2" "${NODE_KEYS[1]}")"
BLOCK+="$(build_block 'vps-insta-3' "$U3" "${NODE_KEYS[2]}")"
BLOCK+="$(build_block 'vps-insta-4' "$U4" "${NODE_KEYS[3]}")"
BLOCK+=$'\n# <<< rotasi_vps nodes <<<\n'

tmp_cfg="$(mktemp)"
if [ -f "$SSH_CONFIG" ]; then
    awk '/^# >>> rotasi_vps nodes >>>$/{skip=1;next} /^# <<< rotasi_vps nodes <<<$/{skip=0;next} !skip{print}' "$SSH_CONFIG" > "$tmp_cfg"
fi
printf '%s\n' "$BLOCK" >> "$tmp_cfg"
cp -f "$tmp_cfg" "$SSH_CONFIG"
rm -f "$tmp_cfg"
chmod 600 "$SSH_CONFIG"
chmod 700 "$SSH_DIR"

# ----- 10. Start layanan -----
svc_restart_or_start() {
    local svc="$1" errfile="$2"
    if rc-service "$svc" status >/dev/null 2>&1; then
        rc-service "$svc" restart >/dev/null 2>&1 || warn "${svc} gagal restart (cek ${errfile})"
    else
        rc-service "$svc" start >/dev/null 2>&1 || warn "${svc} gagal start (cek ${errfile})"
    fi
}
if [ "$SKIP_START" != "1" ]; then
    log "menjalankan / me-restart layanan OpenRC ..."
    svc_restart_or_start sv-realtime /var/log/sv-realtime.err
    for ((_i=1; _i<=15; _i++)); do
        [ -f "${DATA_DIR}/internal_token" ] && [ -f "${DATA_DIR}/agent_token" ] && curl -fsS --max-time 2 http://127.0.0.1:8787/health >/dev/null 2>&1 && break
        sleep 1
    done
    svc_restart_or_start sv-agent /var/log/sv-agent.err
    svc_restart_or_start sv-tunnel /var/log/sv-tunnel.err
    svc_restart_or_start sv-supervisor /var/log/sv-supervisor.err
else
    log "--skip-start: layanan tidak dijalankan"
fi

# ----- 11. Ringkasan & langkah berikutnya -----
echo
log "SELESAI. Ringkasan:"
echo "  Kode & runtime     : ${BOT_DIR}"
echo "  Data / secret      : ${DATA_DIR} (mode 700)"
echo "  PostgreSQL         : database botwa, role botwa, 127.0.0.1:5432"
echo "  .env vps-bot       : ${BOT_DIR}/.env (mode 600)"
echo "  Helper seed env    : ${DATA_DIR}/node_seed.env (mode 600, berisi kredensial DB)"
echo "  SSH bundle node    : ${BUNDLE_DIR} (config, id_ed25519, known_hosts)"
echo "  Public key node    : ${BUNDLE_KEY}.pub"
echo "  Host vps-bot (node): ${VPS_BOT_HOST}:${VPS_BOT_PORT}"
echo "  Dashboard          : password di ${DATA_DIR}/owner_password (dibuat sv-realtime)"
echo
echo "  LANGKAH WAJIB BERIKUTNYA:"
if [ -n "$MISSING_KEYS" ]; then
    echo "  1) Isi API key Instabox (X-API-Key) untuk node: ${MISSING_KEYS}"
    echo "     ke ${DATA_DIR}/instabox_keys.json (mode 600)."
else
    echo "  1) API key Instabox sudah terisi (${KEYS_DST})."
fi
if [ -n "$MISSING_IDS" ]; then
    echo "  2) Isi machine ID Instabox untuk node: ${MISSING_IDS}"
    echo "     ke ${DATA_DIR}/machine_ids.json (mode 600)."
else
    echo "  2) Machine ID Instabox sudah terisi (${IDS_DST})."
fi
echo "  3) Daftarkan 4 public key node di Instabox (SSH key tiap VM) DAN/ATAU jalankan"
echo "     install-node.sh di tiap VM dengan --vps-bot-pubkey '<public key node>'."
echo "  4) Isi User ibssh_... tiap VM di ${SSH_CONFIG} (blok rotasi_vps nodes), atau:"
echo "     curl -fsSL https://raw.githubusercontent.com/${REPO}/${BRANCH}/scripts/set-ssh-users.sh | sudo bash -s -- <user1> <user2> <user3> <user4>"
echo "  5) Seed vault awal (lihat README bagian 'Seeding vault awal') agar supervisor bisa recovery."
echo "  6) Buka dashboard lewat URL di ${DATA_DIR}/tunnel_url (login owner_password)."
echo
echo "  Public key vps-bot -> node (tempel saat install-node.sh):"
for k in "${NODE_KEYS[@]}"; do echo "    $(basename "$k"): $(cat "${k}.pub")"; done
echo "  Cek status: rc-service sv-realtime status; rc-service sv-tunnel status; rc-service sv-supervisor status"
