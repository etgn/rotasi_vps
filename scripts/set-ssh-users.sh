#!/usr/bin/env bash
# ===== set-ssh-users.sh — Update User ibssh_... untuk 4 node di /root/.ssh/config =====
# Dijalankan di vps-bot (idempoten). Hanya mengubah blok antara penanda
# "# >>> rotasi_vps nodes >>>" dan "# <<< rotasi_vps nodes <<<".
#
# Contoh:
#   sudo bash scripts/set-ssh-users.sh ibssh_aaa ibssh_bbb ibssh_ccc ibssh_ddd
#   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/set-ssh-users.sh \
#     | sudo bash -s -- ibssh_aaa ibssh_bbb ibssh_ccc ibssh_ddd
# Opsi: --host ssh.instabox.sh  --port 2222  (atau env INSTABOX_SSH_HOST / INSTABOX_SSH_PORT)
# Urutan user: vps-insta, vps-insta-2, vps-insta-3, vps-insta-4. Pakai "-" untuk mempertahankan user lama.

set -euo pipefail
SSH_DIR="/root/.ssh"
SSH_CONFIG="${SSH_DIR}/config"
INSTA_SSH_HOST="${INSTABOX_SSH_HOST:-ssh.instabox.sh}"
INSTA_SSH_PORT="${INSTABOX_SSH_PORT:-2222}"
USERS=()

die() { printf 'GAGAL: %s\n' "$*" >&2; exit 1; }
log() { printf '[set-ssh-users] %s\n' "$*"; }

while [ $# -gt 0 ]; do
    case "$1" in
        --host) INSTA_SSH_HOST="${2:-}"; shift 2 ;;
        --port) INSTA_SSH_PORT="${2:-}"; shift 2 ;;
        -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        -*) die "argumen tidak dikenal: $1" ;;
        *) USERS+=("$1"); shift ;;
    esac
done

[ "$(id -u)" -eq 0 ] || die "jalankan sebagai root"
[ "${#USERS[@]}" -eq 4 ] || die "butuh tepat 4 user: <vps-insta> <vps-insta-2> <vps-insta-3> <vps-insta-4>"
for u in "$INSTA_SSH_HOST" "$INSTA_SSH_PORT" "${USERS[@]}"; do
    [ "$u" = "-" ] || printf '%s' "$u" | grep -qE '^[A-Za-z0-9._-]+$' || die "nilai tidak valid: $u"
done

mkdir -p "$SSH_DIR"
chmod 700 "$SSH_DIR"

# Ambil user lama dari blok berpenanda (bila ada) untuk nilai "-".
old_users="$(awk '/^# >>> rotasi_vps nodes >>>$/{f=1;next} /^# <<< rotasi_vps nodes <<<$/{f=0} f && /^[[:space:]]*User /{print $2}' "$SSH_CONFIG" 2>/dev/null || true)"
mapfile -t OLD_USERS < <(printf '%s\n' "$old_users")
HOSTS=("vps-insta" "vps-insta-2" "vps-insta-3" "vps-insta-4")
for i in 1 2 3 4; do
    idx=$((i-1))
    u="${USERS[$idx]}"
    if [ "$u" = "-" ]; then
        u="${OLD_USERS[$idx]:-}"
        [ -n "$u" ] || die "user lama untuk ${HOSTS[$idx]} tidak ditemukan; isi manual (bukan '-')"
    fi
    case "$u" in GANTI_*) die "user placeholder untuk ${HOSTS[$idx]}; isi user ibssh_... asli" ;; esac
    USERS[$idx]="$u"
    key="${SSH_DIR}/rotasi_insta_${i}"
    if [ ! -f "$key" ]; then
        ssh-keygen -q -t ed25519 -N "" -C "rotasi-vps-insta-${i}" -f "$key"
        chmod 600 "$key"
        chmod 644 "${key}.pub"
    fi
done

BLOCK="# >>> rotasi_vps nodes >>>"
for i in 1 2 3 4; do
    idx=$((i-1))
    BLOCK+=$'\n'
    BLOCK+="Host ${HOSTS[$idx]}"$'\n'
    BLOCK+="    HostName ${INSTA_SSH_HOST}"$'\n'
    BLOCK+="    User ${USERS[$idx]}"$'\n'
    BLOCK+="    Port ${INSTA_SSH_PORT}"$'\n'
    BLOCK+="    IdentityFile ${SSH_DIR}/rotasi_insta_${i}"$'\n'
    BLOCK+="    IdentitiesOnly yes"$'\n'
    BLOCK+="    ServerAliveInterval 30"$'\n'
    BLOCK+="    ServerAliveCountMax 120"$'\n'
    BLOCK+="    TCPKeepAlive yes"
done
BLOCK+=$'\n# <<< rotasi_vps nodes <<<\n'

tmp="$(mktemp)"
if [ -f "$SSH_CONFIG" ]; then
    awk '/^# >>> rotasi_vps nodes >>>$/{skip=1;next} /^# <<< rotasi_vps nodes <<<$/{skip=0;next} !skip{print}' "$SSH_CONFIG" > "$tmp"
fi
printf '%s\n' "$BLOCK" >> "$tmp"
cat "$tmp" > "$SSH_CONFIG"
rm -f "$tmp"
chmod 600 "$SSH_CONFIG"

log "blok SSH node diperbarui di ${SSH_CONFIG}"
for i in 1 2 3 4; do
    log "  ${HOSTS[$((i-1))]} -> user ${USERS[$((i-1))]} @ ${INSTA_SSH_HOST}:${INSTA_SSH_PORT} (key ${SSH_DIR}/rotasi_insta_${i})"
done
log "uji koneksi (setelah public key terpasang di node):"
for h in "${HOSTS[@]}"; do log "  ssh -F ${SSH_CONFIG} -o BatchMode=yes ${h} true"; done
