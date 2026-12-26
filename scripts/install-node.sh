#!/usr/bin/env bash
# ===== install-node.sh — Installer node Instabox (Debian/Ubuntu, user "user") =====
# Dipasang di SETIAP VM Instabox (4 VM). Harus dijalankan sebagai user "user"
# (yang punya sudo NOPASSWD) atau lewat sudo. Script memakai sudo internal.
#
# Yang dipasang:
#   - paket: ffmpeg, python3 + venv/pip, nodejs >= 20 + npm, openssh-client, dll.
#   - profil whatsapp-bot (default): /data/home/bot_wa (runtime bot), /data/home/venv,
#     /data/workspace/videoworker, systemd bot-wa + opencode-web (disabled, dikendalikan supervisor)
#   - profil generic: /data/home/app (harness universal: app_runner, lease_guard, state_snapshot,
#     snapshot_transfer, app_profile + src/pg), systemd sv-app + sv-agent
#   - /data/home/sv_agent      : sv_agent.js, sv_collector.js (+ package.json type module)
#   - systemd: sv-agent (enabled); layanan aplikasi (disabled, dikendalikan supervisor)
#
# Pemakaian cepat (di tiap VM Instabox, sebagai user "user"):
#   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh | bash
#
# Dengan public key vps-bot agar supervisor bisa SSH ke node ini:
#   curl -fsSL .../install-node.sh | bash -s -- --vps-bot-pubkey "ssh-ed25519 AAAA... rotasi-vps-insta-1"
#
# Opsi:
#   --vps-bot-pubkey KEY   public key vps-bot untuk node ini (ditambahkan ke /data/home/.ssh/authorized_keys)
#   --node-user USER       default: user
#   --app-profile NAME     whatsapp-bot (default) | generic (Node/Python/Go/webhook/bot lain)
#   --app-dir DIR          direktori aplikasi di node (default: WA /data/home/bot_wa, generic /data/home/app)
#   --app-config FILE      salin file JSON app_config.json (tanpa secret!) ke direktori aplikasi
#   --app-src DIR          (generic) salin source proyek lokal (tanpa .env/node_modules/.git) ke direktori aplikasi
#   --skip-packages        lewati apt-get
#   --skip-start           jangan start/restart sv-agent
#   --help
# Env: ROTASI_SRC_DIR (checkout lokal), ROTASI_TARBALL_URL, ROTASI_REPO, ROTASI_BRANCH, VPS_BOT_PUBKEY,
#      APP_PROFILE, APP_DIR, APP_CONFIG_FILE, APP_SRC_DIR

set -euo pipefail

REPO="${ROTASI_REPO:-etgn/rotasi_vps}"
BRANCH="${ROTASI_BRANCH:-main}"
TARBALL_URL="${ROTASI_TARBALL_URL:-https://codeload.github.com/${REPO}/tar.gz/refs/heads/${BRANCH}}"
NODE_USER="${NODE_USER:-user}"
NODE_HOME="/data/home"
BOT_DIR="${NODE_HOME}/bot_wa"
WORKER_DIR="/data/workspace/videoworker"
VENV_DIR="${NODE_HOME}/venv"
SV_AGENT_DIR="${NODE_HOME}/sv_agent"
VPS_BOT_PUBKEY="${VPS_BOT_PUBKEY:-}"
APP_PROFILE="${APP_PROFILE:-whatsapp-bot}"
APP_DIR="${APP_DIR:-}"
APP_CONFIG_FILE="${APP_CONFIG_FILE:-}"
APP_SRC_DIR="${APP_SRC_DIR:-}"
SKIP_PACKAGES=0
SKIP_START=0
TMP_SRC=""

log()  { printf '[install-node] %s\n' "$*"; }
warn() { printf '[install-node] PERINGATAN: %s\n' "$*" >&2; }
die()  { printf '[install-node] GAGAL: %s\n' "$*" >&2; exit 1; }

usage() {
    awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0" 2>/dev/null || true
}

cleanup() { [ -n "$TMP_SRC" ] && [ -d "$TMP_SRC" ] && rm -rf "$TMP_SRC"; return 0; }
trap cleanup EXIT

while [ $# -gt 0 ]; do
    case "$1" in
        --vps-bot-pubkey) VPS_BOT_PUBKEY="${2:-}"; shift 2 ;;
        --node-user)      NODE_USER="${2:-}"; shift 2 ;;
        --app-profile)    APP_PROFILE="${2:-}"; shift 2 ;;
        --app-dir)        APP_DIR="${2:-}"; shift 2 ;;
        --app-config)     APP_CONFIG_FILE="${2:-}"; shift 2 ;;
        --app-src)        APP_SRC_DIR="${2:-}"; shift 2 ;;
        --skip-packages)  SKIP_PACKAGES=1; shift ;;
        --skip-start)     SKIP_START=1; shift ;;
        -h|--help)        usage; exit 0 ;;
        *) die "argumen tidak dikenal: $1 (pakai --help)" ;;
    esac
done

# ----- Sudo & user target -----
if [ "$(id -u)" -eq 0 ]; then
    SUDO=""
    SUDO_AS_USER=(runuser -u "$NODE_USER" --)
else
    command -v sudo >/dev/null 2>&1 || die "sudo tidak ditemukan"
    sudo -n true 2>/dev/null || die "butuh sudo NOPASSWD untuk user $(id -un) (Instabox default: user punya sudo NOPASSWD)"
    SUDO="sudo -n"
    SUDO_AS_USER=(sudo -n -u "$NODE_USER")
fi
id "$NODE_USER" >/dev/null 2>&1 || die "user '$NODE_USER' tidak ditemukan (gunakan --node-user)"
case "$APP_PROFILE" in
    whatsapp-bot|generic) ;;
    *) die "--app-profile harus whatsapp-bot atau generic (diberikan: $APP_PROFILE)" ;;
esac
if [ "$APP_PROFILE" = "generic" ]; then
    TARGET_DIR="${APP_DIR:-${NODE_HOME}/app}"
else
    TARGET_DIR="${APP_DIR:-$BOT_DIR}"
fi
case "$TARGET_DIR" in
    /*) ;;
    *) die "--app-dir harus path absolut: $TARGET_DIR" ;;
esac
case "$TARGET_DIR" in
    *[!A-Za-z0-9._/@+-]*) die "--app-dir memuat karakter tidak didukung (hanya A-Za-z0-9._/@+-): $TARGET_DIR" ;;
esac
if [ -n "$APP_CONFIG_FILE" ] && [ ! -f "$APP_CONFIG_FILE" ]; then die "--app-config tidak ditemukan: $APP_CONFIG_FILE"; fi
if [ "$APP_PROFILE" = "whatsapp-bot" ] && [ -n "$APP_SRC_DIR" ]; then
    die "--app-src hanya untuk --app-profile generic"
fi
NODE_GROUP="$(id -gn "$NODE_USER")"
NODE_UID="$(id -u "$NODE_USER")"

CUR_USER="$(id -un)"
RUN_PATH="${PATH}"
run_user() {
    if [ "$CUR_USER" = "$NODE_USER" ]; then
        env HOME="$NODE_HOME" USER="$NODE_USER" LOGNAME="$NODE_USER" TMPDIR=/data/tmp PATH="$RUN_PATH" "$@"
    else
        "${SUDO_AS_USER[@]}" env HOME="$NODE_HOME" USER="$NODE_USER" LOGNAME="$NODE_USER" TMPDIR=/data/tmp PATH="$RUN_PATH" "$@"
    fi
}

[ -f /etc/os-release ] || die "/etc/os-release tidak ada"
command -v apt-get >/dev/null 2>&1 || die "installer node ini untuk Debian/Ubuntu (apt). Untuk distro lain lihat docs/OPERASIONAL.md."

# ----- 1. Sumber repo -----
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

# ----- 2. Paket sistem -----
if [ "$SKIP_PACKAGES" != "1" ]; then
    log "apt-get update & install paket (ffmpeg, python3-venv, build tools, ssh client) ..."
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq || die "apt-get update gagal"
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
        ffmpeg python3 python3-venv python3-pip python3-dev build-essential \
        curl ca-certificates openssh-client tar gzip xz-utils >/dev/null || die "apt-get install paket dasar gagal"
fi
command -v ffmpeg >/dev/null 2>&1 || die "ffmpeg tidak ditemukan"
command -v ffprobe >/dev/null 2>&1 || die "ffprobe tidak ditemukan"
command -v python3 >/dev/null 2>&1 || die "python3 tidak ditemukan"
command -v ssh >/dev/null 2>&1 || die "ssh client tidak ditemukan"

# ----- 3. Node.js >= 20 + npm -----
node_major() { [ -n "${1:-}" ] && "$1" -p 'parseInt(process.versions.node,10)' 2>/dev/null || echo 0; }
NODE_BIN="$(command -v node || true)"
if [ "$(node_major "$NODE_BIN")" -lt 20 ]; then
    log "memasang nodejs + npm via apt ..."
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends nodejs npm >/dev/null 2>&1 || true
    NODE_BIN="$(command -v node || true)"
fi
if [ "$(node_major "$NODE_BIN")" -lt 20 ]; then
    log "node belum >= 20; memasang NodeSource 22.x ..."
    curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource_setup.sh || die "gagal unduh NodeSource setup"
    $SUDO bash /tmp/nodesource_setup.sh >/dev/null || die "NodeSource setup gagal"
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null || die "gagal install nodejs dari NodeSource"
    rm -f /tmp/nodesource_setup.sh
    NODE_BIN="$(command -v node || true)"
fi
NODE_BIN="$(command -v node || true)"
NPM_BIN="$(command -v npm || true)"
[ "$(node_major "$NODE_BIN")" -ge 20 ] || die "Node.js >= 20 tidak tersedia (node='${NODE_BIN:-}')"
[ -n "$NPM_BIN" ] || die "npm tidak tersedia"
log "node: $NODE_BIN ($("$NODE_BIN" -v)), npm: $NPM_BIN"
RUN_PATH="$(dirname "$NODE_BIN"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# ----- 4. Direktori dasar -----
log "menyiapkan direktori data ..."
$SUDO mkdir -p "$BOT_DIR/src/pg" "$NODE_HOME/sv_agent" "$NODE_HOME/insta_state" "$WORKER_DIR" "$VENV_DIR" /data/tmp "$TARGET_DIR"
$SUDO chown "$NODE_USER:$NODE_GROUP" "$NODE_HOME" /data/workspace
$SUDO chown -R "$NODE_USER:$NODE_GROUP" "$BOT_DIR" "$TARGET_DIR" "$NODE_HOME/sv_agent" "$NODE_HOME/insta_state" "$WORKER_DIR" "$VENV_DIR"
$SUDO chmod 700 "$NODE_HOME" "$NODE_HOME/insta_state" "$NODE_HOME/sv_agent" "$VENV_DIR" /data/workspace "$WORKER_DIR"
$SUDO chmod 1777 /data/tmp
$SUDO chown root:root /data/tmp

# ----- 5. Salin file runtime (tanpa .env / auth / node_config) -----
if [ "$APP_PROFILE" = "generic" ]; then
    log "menyalin harness universal ke ${TARGET_DIR} ..."
    HARNESS_FILES="
app_profile.mjs
app_runner.mjs
lease_guard.mjs
state_snapshot.mjs
snapshot_transfer.mjs
pg_db.js
pg_tunnel.js
"
    for rel in $HARNESS_FILES; do
        [ -f "$SRC_DIR/$rel" ] || die "file repo hilang: $rel"
        $SUDO mkdir -p "$(dirname "${TARGET_DIR}/${rel}")"
        $SUDO cp -f "$SRC_DIR/$rel" "${TARGET_DIR}/${rel}"
        $SUDO chown "$NODE_USER:$NODE_GROUP" "${TARGET_DIR}/${rel}"
        $SUDO chmod 600 "${TARGET_DIR}/${rel}"
    done
    for f in build cf connection diagnostics errors index large pool protocol query result socket startup subscribe types; do
        [ -f "$SRC_DIR/src/pg/${f}.js" ] || die "file repo hilang: src/pg/${f}.js"
        $SUDO mkdir -p "${TARGET_DIR}/src/pg"
        $SUDO cp -f "$SRC_DIR/src/pg/${f}.js" "${TARGET_DIR}/src/pg/${f}.js"
        $SUDO chown "$NODE_USER:$NODE_GROUP" "${TARGET_DIR}/src/pg/${f}.js"
        $SUDO chmod 600 "${TARGET_DIR}/src/pg/${f}.js"
    done
    $SUDO chown "$NODE_USER:$NODE_GROUP" "$TARGET_DIR" "${TARGET_DIR}/src" "${TARGET_DIR}/src/pg" 2>/dev/null || true
    $SUDO chmod 775 "$TARGET_DIR"
else
log "menyalin runtime bot ke ${TARGET_DIR} ..."
RUNTIME_FILES="
app_profile.mjs
app_runner.mjs
lease_guard.mjs
state_snapshot.mjs
snapshot_transfer.mjs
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
sv_users.js
src/rich.js
src/pg/build.js
src/pg/cf.js
src/pg/connection.js
src/pg/diagnostics.js
src/pg/errors.js
src/pg/index.js
src/pg/large.js
src/pg/pool.js
src/pg/protocol.js
src/pg/query.js
src/pg/result.js
src/pg/socket.js
src/pg/startup.js
src/pg/subscribe.js
src/pg/types.js
package.json
opencode-web.service
"
for rel in $RUNTIME_FILES; do
    [ -f "$SRC_DIR/$rel" ] || die "file repo hilang: $rel"
    $SUDO mkdir -p "$(dirname "${TARGET_DIR}/${rel}")"
    $SUDO cp -f "$SRC_DIR/$rel" "${TARGET_DIR}/${rel}"
    $SUDO chown "$NODE_USER:$NODE_GROUP" "${TARGET_DIR}/${rel}"
    $SUDO chmod 600 "${TARGET_DIR}/${rel}"
done
$SUDO cp -f "$SRC_DIR/package-lock.json" "${TARGET_DIR}/package-lock.json"
$SUDO chown "$NODE_USER:$NODE_GROUP" "${TARGET_DIR}/package-lock.json"
$SUDO chmod 600 "${TARGET_DIR}/package-lock.json"
$SUDO chown "$NODE_USER:$NODE_GROUP" "$TARGET_DIR" "${TARGET_DIR}/src" "${TARGET_DIR}/src/pg"
$SUDO chmod 755 "$TARGET_DIR" "${TARGET_DIR}/src" "${TARGET_DIR}/src/pg"
# Pastikan direktori bisa ditulis user (supervisor menulis node_config.json lewat SSH user).
$SUDO chmod 775 "$TARGET_DIR"
fi

# ----- 5b. Source proyek & app_config (mode universal/generic) -----
if [ "$APP_PROFILE" = "generic" ] && [ -n "$APP_SRC_DIR" ]; then
    [ -d "$APP_SRC_DIR" ] || die "--app-src bukan direktori: $APP_SRC_DIR"
    log "menyalin source proyek dari ${APP_SRC_DIR} ke ${TARGET_DIR} ..."
    tmp_tar="$(mktemp)"
    tar -C "$APP_SRC_DIR" -cf "$tmp_tar" \
        --exclude='./.git' --exclude='./node_modules' --exclude='./.venv' --exclude='./venv' \
        --exclude='./__pycache__' --exclude='./.env' --exclude='./app_config.json' \
        --exclude='./node_config.json' --exclude='./staging' --exclude='./sv_runtime' \
        --exclude='./auth_info_baileys' --exclude='./.sv' --exclude='./.ssh' \
        --exclude='./*.log' --exclude='./*.db' --exclude='./*.sqlite*' . || { rm -f "$tmp_tar"; die "gagal mengarsipkan --app-src"; }
    $SUDO tar -C "$TARGET_DIR" -xf "$tmp_tar" || { rm -f "$tmp_tar"; die "gagal mengekstrak --app-src"; }
    rm -f "$tmp_tar"
    $SUDO chown -R "$NODE_USER:$NODE_GROUP" "$TARGET_DIR"
    $SUDO chmod 775 "$TARGET_DIR"
    warn "source proyek disalin tanpa .env/app_config.json; pastikan dependency proyek terpasang di node."
fi
if [ -n "$APP_CONFIG_FILE" ]; then
    node -e 'const fs=require("fs");const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(!o||typeof o!=="object"||Array.isArray(o))throw new Error("harus objek JSON");' "$APP_CONFIG_FILE" || die "format --app-config tidak valid"
    $SUDO cp -f "$APP_CONFIG_FILE" "${TARGET_DIR}/app_config.json"
    $SUDO chown "$NODE_USER:$NODE_GROUP" "${TARGET_DIR}/app_config.json"
    $SUDO chmod 600 "${TARGET_DIR}/app_config.json"
    log "app_config.json disalin ke ${TARGET_DIR} (pastikan tidak memuat secret; gunakan .env)"
fi
if [ "$APP_PROFILE" = "generic" ] && [ -z "$APP_CONFIG_FILE" ]; then
    warn "profil generic tanpa --app-config: siapkan app_config.json (lihat templates/app_config.generic.example) berisi run.command proyek"
fi

# ----- 6. Dependensi npm -----
if [ "$APP_PROFILE" = "whatsapp-bot" ]; then
    log "npm ci (butuh jaringan) ..."
    run_user bash -c 'cd "$1" && npm ci --omit=dev --no-audit --no-fund' _ "$TARGET_DIR" >/dev/null || die "npm ci gagal di ${TARGET_DIR}"
    for mod in better-sqlite3 @whiskeysockets/baileys sharp dotenv ws; do
        [ -d "${TARGET_DIR}/node_modules/${mod}" ] || die "node_modules/${mod} tidak terpasang"
    done
elif [ -f "${TARGET_DIR}/package.json" ]; then
    log "memasang dependency Node proyek di ${TARGET_DIR} ..."
    if [ -f "${TARGET_DIR}/package-lock.json" ]; then
        run_user bash -c 'cd "$1" && npm ci --omit=dev --no-audit --no-fund' _ "$TARGET_DIR" >/dev/null || die "npm ci proyek gagal di ${TARGET_DIR}"
    else
        run_user bash -c 'cd "$1" && npm install --omit=dev --no-audit --no-fund' _ "$TARGET_DIR" >/dev/null || die "npm install proyek gagal di ${TARGET_DIR}"
    fi
fi

# ----- 7. Worker Python (khusus profil bot WhatsApp) -----
if [ "$APP_PROFILE" = "whatsapp-bot" ]; then
log "menyalin worker tools ke ${WORKER_DIR} ..."
for f in sodl.py autoclip.py stylemimic.py; do
    $SUDO cp -f "$SRC_DIR/worker/$f" "${WORKER_DIR}/${f}"
    $SUDO chown "$NODE_USER:$NODE_GROUP" "${WORKER_DIR}/${f}"
    $SUDO chmod 600 "${WORKER_DIR}/${f}"
done
# requirements disalin ke direktori user agar installer tetap bekerja saat dijalankan via sudo.
$SUDO cp -f "$SRC_DIR/worker/requirements.txt" "${WORKER_DIR}/requirements.txt"
$SUDO chown "$NODE_USER:$NODE_GROUP" "${WORKER_DIR}/requirements.txt"
$SUDO chmod 600 "${WORKER_DIR}/requirements.txt"
log "menyiapkan venv Python di ${VENV_DIR} ..."
if [ ! -x "${VENV_DIR}/bin/python" ]; then
    run_user python3 -m venv "$VENV_DIR" || die "gagal membuat venv ${VENV_DIR}"
fi
run_user "${VENV_DIR}/bin/pip" install --no-cache-dir --disable-pip-version-check -q -r "${WORKER_DIR}/requirements.txt" || die "pip install requirements gagal"
"${VENV_DIR}/bin/python" --version >/dev/null 2>&1 || die "python venv tidak berfungsi"
"${VENV_DIR}/bin/yt-dlp" --version >/dev/null 2>&1 || die "yt-dlp di venv tidak berfungsi"
else
    log "profil generic: worker Python/venv WA dilewati (pasang dependency proyek sendiri bila perlu)"
fi

# ----- 8. sv_agent -----
log "menyalin sv_agent ke ${SV_AGENT_DIR} ..."
for f in sv_agent.js sv_collector.js; do
    $SUDO cp -f "$SRC_DIR/$f" "${SV_AGENT_DIR}/${f}"
    $SUDO chown "$NODE_USER:$NODE_GROUP" "${SV_AGENT_DIR}/${f}"
    $SUDO chmod 600 "${SV_AGENT_DIR}/${f}"
done
if [ ! -f "${SV_AGENT_DIR}/package.json" ]; then
    $SUDO tee "${SV_AGENT_DIR}/package.json" >/dev/null <<'EOF'
{
  "name": "sv-agent",
  "private": true,
  "type": "module"
}
EOF
    $SUDO chown "$NODE_USER:$NODE_GROUP" "${SV_AGENT_DIR}/package.json"
    $SUDO chmod 600 "${SV_AGENT_DIR}/package.json"
fi

# ----- 9. SSH node: terima koneksi dari vps-bot -----
$SUDO mkdir -p "${NODE_HOME}/.ssh"
$SUDO chown "$NODE_USER:$NODE_GROUP" "${NODE_HOME}/.ssh"
$SUDO chmod 700 "${NODE_HOME}/.ssh"
if [ -n "$VPS_BOT_PUBKEY" ]; then
    case "$VPS_BOT_PUBKEY" in
        ssh-ed25519\ *|ssh-rsa\ *|ecdsa-sha2-*\ *) ;;
        *) die "--vps-bot-pubkey bukan public key OpenSSH yang valid" ;;
    esac
    if printf '%s' "$VPS_BOT_PUBKEY" | grep -q $'\n'; then die "--vps-bot-pubkey tidak boleh multi-baris"; fi
    $SUDO touch "${NODE_HOME}/.ssh/authorized_keys"
    $SUDO chown "$NODE_USER:$NODE_GROUP" "${NODE_HOME}/.ssh/authorized_keys"
    $SUDO chmod 600 "${NODE_HOME}/.ssh/authorized_keys"
    if ! $SUDO grep -qxF "$VPS_BOT_PUBKEY" "${NODE_HOME}/.ssh/authorized_keys"; then
        printf '%s\n' "$VPS_BOT_PUBKEY" | $SUDO tee -a "${NODE_HOME}/.ssh/authorized_keys" >/dev/null
        log "public key vps-bot ditambahkan ke ${NODE_HOME}/.ssh/authorized_keys"
    else
        log "public key vps-bot sudah ada di authorized_keys"
    fi
elif [ "$CUR_USER" = "$NODE_USER" ] || [ "$(id -u)" -eq 0 ]; then
    warn "--vps-bot-pubkey tidak diberikan; supervisor belum bisa SSH ke node ini sampai public key vps-bot ditambahkan ke ${NODE_HOME}/.ssh/authorized_keys"
fi

# ----- 10. systemd units (path node disesuaikan) -----
log "memasang systemd unit (ExecStart node: ${NODE_BIN}) ..."
install_unit() {
    local src="$1" dst="$2"
    local tmp
    tmp="$(mktemp)"
    sed -e "s#/usr/local/bin/node#${NODE_BIN}#g" \
        -e "s#/data/home/bot_wa#${TARGET_DIR}#g" \
        -e "s#^User=user\$#User=${NODE_USER}#" \
        -e "s#^Group=user\$#Group=${NODE_GROUP}#" \
        "$SRC_DIR/services/systemd/${src}" > "$tmp"
    $SUDO cp -f "$tmp" "/etc/systemd/system/${dst}"
    rm -f "$tmp"
    $SUDO chmod 644 "/etc/systemd/system/${dst}"
}
if [ "$APP_PROFILE" = "whatsapp-bot" ]; then
    install_unit bot-wa.service bot-wa.service
    install_unit opencode-web.service opencode-web.service
else
    # sv-app.service: runner universal; WorkingDirectory/ExecStart mengikuti TARGET_DIR.
    tmp_unit="$(mktemp)"
    sed -e "s#/usr/local/bin/node#${NODE_BIN}#g" \
        -e "s#^User=user\$#User=${NODE_USER}#" \
        -e "s#^Group=user\$#Group=${NODE_GROUP}#" \
        -e "s#/data/home/app#${TARGET_DIR}#g" \
        "$SRC_DIR/services/systemd/sv-app.service" > "$tmp_unit"
    $SUDO cp -f "$tmp_unit" /etc/systemd/system/sv-app.service
    rm -f "$tmp_unit"
    $SUDO chmod 644 /etc/systemd/system/sv-app.service
fi
install_unit sv-agent.service sv-agent.service
$SUDO systemctl daemon-reload

# Semua layanan aplikasi dikendalikan supervisor: jangan auto-start saat boot.
for svc_unit in bot-wa opencode-web sv-app; do
    $SUDO systemctl disable "${svc_unit}" >/dev/null 2>&1 || true
done
$SUDO systemctl enable sv-agent >/dev/null 2>&1 || true
if [ "$SKIP_START" != "1" ]; then
    $SUDO systemctl restart sv-agent || warn "sv-agent gagal start (agent_config.json akan diisi sv-tunnel dari vps-bot)"
fi

# ----- 11. Ringkasan -----
echo
log "SELESAI. Ringkasan node:"
echo "  user/group        : ${NODE_USER}:${NODE_GROUP} (home ${NODE_HOME})"
echo "  node / npm        : ${NODE_BIN} ($("$NODE_BIN" -v)) / ${NPM_BIN}"
echo "  profil aplikasi   : ${APP_PROFILE}"
echo "  direktori aplikasi: ${TARGET_DIR}"
echo "  runtime bot       : ${BOT_DIR}"
if [ "$APP_PROFILE" = "whatsapp-bot" ]; then
    echo "  venv python       : ${VENV_DIR} (yt-dlp $("${VENV_DIR}/bin/yt-dlp" --version 2>/dev/null | head -n1))"
    echo "  worker tools      : ${WORKER_DIR}"
fi
echo "  sv_agent          : ${SV_AGENT_DIR}"
if [ "$APP_PROFILE" = "whatsapp-bot" ]; then
    echo "  systemd           : sv-agent (enabled), bot-wa/opencode-web (disabled, dikendalikan supervisor)"
else
    echo "  systemd           : sv-agent (enabled), sv-app (disabled, dikendalikan supervisor)"
fi
echo
if [ "$APP_PROFILE" = "whatsapp-bot" ]; then
echo "  Catatan: bot-wa.service TIDAK dijalankan oleh installer ini. Supervisor di vps-bot"
echo "  yang akan: sinkron runtime + ssh_bundle -> restore snapshot vault -> tulis node_config.json"
echo "  -> issue lease -> start opencode-web & bot-wa saat node ini menjadi aktif."
echo "  .env (DATABASE_URL port 15432 + GEMINI_API_KEY) masuk lewat restore snapshot vault,"
echo "  bukan dibuat di sini. node_config.json dibuat supervisor saat node aktif."
else
echo "  Catatan (profil generic): sv-app.service TIDAK dijalankan oleh installer ini."
echo "  Lengkapi app_config.json proyek di node/vps-bot (run.command, state, healthUrl),"
echo "  siapkan .env proyek lewat restore snapshot atau seeding vault, lalu supervisor di"
echo "  vps-bot akan: sinkron runtime proyek -> restore snapshot vault -> tulis node_config.json"
echo "  -> issue lease -> start sv-app saat node ini menjadi aktif."
echo "  Source proyek dapat diletakkan di vps-bot (runtime.sourceDir) agar disinkronkan otomatis."
fi
