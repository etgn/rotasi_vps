# Rotasi VPS & Supervisor Instabox (`etgn/rotasi_vps`)

Sistem rotasi dan supervisor otomatis berarsitektur **cold-standby** untuk mengelola pool **4 VPS/VM Instabox** yang menjalankan layanan apa pun secara bergantian tanpa kehilangan state. Sistem ini **universal**: mendukung **Bot WhatsApp (Baileys) + OpenCode** sebagai profil bawaan (`whatsapp-bot`) dan proyek non-WhatsApp seperti bot Telegram, webhook/API, worker, atau scraper lewat profil `generic`.

---

## 📋 Jawaban Kebutuhan: Berapa VPS/VM yang Dibutuhkan?

Untuk menjalankan sistem ini secara optimal dan andal, Anda membutuhkan **5 unit mesin** (1 VPS Kontrol Utama + 4 VM Pekerja Instabox):

1. **1 Unit VPS Kontrol (vps-bot)** — *Control Plane & Hub*
   - **Fungsi**: Menjalankan supervisor cold-standby (`cold_supervisor.js`), basis data utama PostgreSQL 18 lokal, server realtime status (`sv_realtime.js`), Cloudflare Tunnel (`sv_tunnel.js`), serta penyimpanan vault terenkripsi AES-256-GCM. Tidak menjalankan aplikasi proyek secara langsung.
   - **Rekomendasi Spesifikasi**: Minimal 1 vCPU, 1 GB RAM, 15–20 GB Disk (Alpine Linux 3.24+ atau Debian 12/13 dengan OpenRC/systemd).
2. **4 Unit VM Pekerja Instabox (vps-insta, vps-insta-2, vps-insta-3, vps-insta-4)** — *Worker Pool*
   - **Fungsi**: Bergantian (cold-standby rotasi) menjadi node aktif yang menjalankan layanan proyek:
     - profil `whatsapp-bot`: bot WhatsApp (`index.js`), worker video Python (`yt-dlp`, `ffmpeg`), serta peladen OpenCode (`opencode serve`);
     - profil `generic`: aplikasi proyek apa pun lewat `app_runner.mjs` (mis. `python3 bot.py` atau `node server.mjs`) di `sv-app.service`.
   - **Rekomendasi Spesifikasi**: VM Instabox Free/Paid (minimal 2–4 vCPU, 4–8 GB RAM, 20 GB Disk SSD, Debian 13 Trixie, user `user` dengan sudo NOPASSWD).

---

## 🏛️ Arsitektur Sistem

1. **Cold-Standby Pool & Rotasi Berkala**:
   - Hanya **1 node pekerja yang aktif** (pemegang lease) pada satu waktu. Tiga node lainnya dalam keadaan *stopped/paused* (hemat sumber daya & mematuhi batasan Free Plan).
   - Rotasi otomatis dilakukan setiap **5,5 jam** (di bawah batas 6 jam/480 menit), atau lebih cepat jika node aktif mengalami cooldown/offline.
2. **Dua Profil Aplikasi (satu inti supervisor)**:
   - `whatsapp-bot` (bawaan): layanan primer `bot-wa`, 35 file runtime bot, PostgreSQL + auth Baileys, worker Python, dan sidecar `opencode-web`.
   - `generic`: layanan primer `sv-app`, harness universal (`app_runner.mjs`, `lease_guard.mjs`, `state_snapshot.mjs`, `app_profile.mjs`, `snapshot_transfer.mjs`), source proyek disinkronkan dari `runtime.sourceDir`, dan heartbeat kesiapan aplikasi via `run.healthUrl` (opsional).
   - Profil dan seluruh asumsi proyek dibaca dari `app_config.json` + `app_profile.mjs` (tanpa secret di config).
3. **Vault Terenkripsi (AES-256-GCM)**:
   - Setiap ~30 detik (atau saat failover/rotasi), state konsisten (`.env`, file state sesuai `state.files`, auth sesuai profil, direktori tambahan) dipack dan disimpan ke vault terenkripsi di `vps-bot`. Kunci vault (`vault.key`) bersifat lokal dan **tidak pernah dikirim** ke Instabox.
4. **Tunnel PostgreSQL Aman**:
   - Basis data terpusat di PostgreSQL 18 `vps-bot`. Node Instabox yang sedang aktif membuka tunnel SSH lokal (`127.0.0.1:15432 → 127.0.0.1:5432`) secara otomatis via `pg_tunnel.js` bila profil memakai PostgreSQL.
5. **Lease Guard & Self-Fencing**:
   - Aplikasi di node pekerja berjalan di bawah `app_runner.mjs` / `lease_guard.mjs` dan terus mengirim heartbeat lewat HTTPS tunnel. Jika lease dicabut, supervisor berpindah, atau koneksi terputus melebihi grace period (45 detik), aplikasi dihentikan otomatis (*self-fence*) untuk mencegah dua instance aktif bersamaan.
6. **Dashboard Real-Time & Kartu `.sv`**:
   - Owner dapat memantau status semua VPS secara real-time via perintah `.sv` di WhatsApp (mengirim Rich Response HTML / kartu interaktif) atau melalui web dashboard yang dilindungi password owner (`/login`, `/dashboard`).

---

## 📂 Struktur Berkas Repository

```text
.
├── cold_supervisor.js       # Inti supervisor cold-standby & rotasi (di vps-bot)
├── app_profile.mjs          # Sumber tunggal profil whatsapp-bot/generic + validasi app_config.json
├── app_runner.mjs           # Runner universal proses aplikasi di node (lease, heartbeat, health check)
├── lease_guard.mjs          # Heartbeat + self-fencing generik (dipakai app_runner.mjs & bot WA)
├── lease_guard.js           # Shim kompatibilitas ESM untuk bot WhatsApp lama
├── state_snapshot.mjs       # Alat pack/extract/info snapshot state universal (WA & generic)
├── snapshot_transfer.mjs    # Transfer snapshot terenkripsi lewat tunnel HTTPS
├── sv_instabox_api.js       # Klien REST API Instabox (start, stop, status, machine ID dinamis)
├── sv_vault.js              # Manajemen vault snapshot terenkripsi AES-256-GCM
├── sv_vault_cli.js          # CLI manual untuk seeding dan verifikasi vault
├── sv_tunnel.js             # Manajer Cloudflare Quick Tunnel untuk dashboard .sv
├── sv_realtime.js           # Server realtime metrik, WebSocket, heartbeat generik, & dashboard
├── sv_dashboard.html        # Antarmuka web dashboard interaktif
├── sv_agent.js              # Agent pengumpul metrik read-only
├── sv_collector.js          # Kolektor metrik sistem (/proc, systemctl, disk)
├── sv_users.js              # Manajer daftar pengguna & mapping LID WhatsApp
├── index.js                 # Bot WhatsApp utama (Baileys) + integrasi OpenCode V2
├── sv_tools.js              # Kumpulan fungsi tool AI, pemrosesan media, & utility
├── gemini_pool.js           # Pool manajemen multi API key Google Gemini (rotasi key & retry)
├── memory_store.js          # Penyimpanan riwayat obrolan AI
├── face_memory.js           # Fitur memori pengenalan wajah (face description & compare)
├── vps_status.js            # Generator kartu rich response HTML untuk perintah .sv
├── insta_pool.js            # Manajemen status pool Instabox & sinkronisasi hub
├── pg_db.js                 # Wrapper PostgreSQL async + tunnel wait
├── pg_tunnel.js             # Manajer SSH local-forward port 15432 ke vps-bot
├── opencode-web.service     # Unit systemd peladen OpenCode V2
├── package.json             # Dependensi Node.js (baileys, better-sqlite3, ws, pino, dll)
├── package-lock.json        # Lockfile dependensi
├── src/
│   ├── rich.js              # Helper pengiriman Rich Response WhatsApp
│   └── pg/                  # Driver PostgreSQL native murni JavaScript (16 file)
├── worker/                  # Worker Python profil WhatsApp (sodl.py, autoclip.py, stylemimic.py)
├── keepalive/               # Skrip pemelihara pool Instabox
├── examples/
│   ├── telegram-bot/        # Contoh proyek non-WA: bot Telegram long-polling (Python)
│   └── webhook-api/         # Contoh proyek non-WA: webhook/API Node + healthUrl
├── services/
│   ├── openrc/              # Unit OpenRC vps-bot (5 layanan)
│   └── systemd/             # Unit systemd Instabox (bot-wa, opencode-web, sv-agent, sv-app)
├── scripts/
│   ├── install-vps-bot.sh   # Installer otomatis vps-bot (Alpine + PostgreSQL 18)
│   ├── install-node.sh      # Installer otomatis node Instabox (Debian 13, WA/generic)
│   ├── pair-whatsapp.mjs    # Skrip pairing WhatsApp standalone (menghasilkan creds.json)
│   ├── seed-vault.sh        # Pembungkus snapshot awal ke vault (WA/generic, --config)
│   ├── set-ssh-users.sh     # Pengatur user SSH `ibssh_*` untuk 4 node
│   └── instabox-machines.mjs# Helper pencari Machine ID Instabox via API key
├── templates/               # Template .env, keys, SSH, dan app_config.generic.example
└── docs/                    # Dokumentasi arsitektur, operasional, keamanan
```

---

## 🚀 Cara Instalasi & Penggunaan (Profil Bot WhatsApp — Bawaan)

### Langkah 1: Instalasi VPS Kontrol (`vps-bot`)
Jalankan perintah berikut di **VPS Kontrol** (Alpine Linux + OpenRC, sebagai `root`):

```bash
curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-vps-bot.sh | sudo bash
```
*Dengan opsi khusus (misal port SSH custom atau menyertakan `app_config.json` profil universal):*
```bash
sudo bash scripts/install-vps-bot.sh --vps-bot-port 22 --app-config /path/app_config.json
```
Installer akan memasang Node.js, PostgreSQL 18, cloudflared, unit layanan OpenRC, serta mencetak public key untuk node pekerja.

### Langkah 2: Konfigurasi API Key & Machine ID Instabox
1. Isi API key Instabox Anda ke `/root/bot_wa/sv_runtime/instabox_keys.json` (mode 600):
   ```json
   {
     "vps-insta": "ibk_xxxxxxxxxxxxxxxx",
     "vps-insta-2": "ibk_xxxxxxxxxxxxxxxx",
     "vps-insta-3": "ibk_xxxxxxxxxxxxxxxx",
     "vps-insta-4": "ibk_xxxxxxxxxxxxxxxx"
   }
   ```
2. Jalankan helper untuk mendeteksi Machine ID secara otomatis:
   ```bash
   node /root/bot_wa/scripts/instabox-machines.mjs
   ```
   Salin hasil output ke `/root/bot_wa/sv_runtime/machine_ids.json` (mode 600).
3. Atur user SSH `ibssh_*` Instabox Anda di `/root/.ssh/config`:
   ```bash
   sudo bash /root/bot_wa/scripts/set-ssh-users.sh ibssh_node1 ibssh_node2 ibssh_node3 ibssh_node4
   ```

### Langkah 3: Pairing WhatsApp & Seeding Vault Awal
Agar supervisor dapat melakukan *recovery* pertama kali, Anda perlu melakukan pairing WhatsApp dan membungkus data awal ke vault:
1. Buat direktori seed sementara di vps-bot:
   ```bash
   mkdir -p /root/seed_bot
   ```
2. Salin template `.env` node-style dan isi `GEMINI_API_KEY`:
   ```bash
   cp /root/bot_wa/sv_runtime/node_seed.env /root/seed_bot/.env
   chmod 600 /root/seed_bot/.env
   nano /root/seed_bot/.env
   ```
3. Jalankan skrip pairing WhatsApp untuk menghasilkan `auth_info_baileys/creds.json`:
   ```bash
   node /root/bot_wa/scripts/pair-whatsapp.mjs --dir /root/seed_bot --phone 62812xxxxxxxx
   ```
   Masukkan kode pairing yang muncul di WhatsApp ponsel Anda.
4. Bungkus dan masukkan ke vault terenkripsi:
   ```bash
   bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot
   ```
5. Verifikasi vault:
   ```bash
   node /root/bot_wa/sv_vault_cli.js verify
   ```

### Langkah 4: Instalasi Node Pekerja Instabox (4 VM)
Jalankan perintah berikut di **masing-masing dari 4 VM Instabox** (Debian 13, sebagai user `user` yang punya hak sudo NOPASSWD):

```bash
curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh | bash -s -- --vps-bot-pubkey "ssh-ed25519 AAAA... (public key dari vps-bot)"
```
*(Public key vps-bot tercetak di akhir instalasi `install-vps-bot.sh`. Tanpa opsi profil, installer memasang runtime bot WhatsApp.)*

---

## 🧩 Mode Universal untuk Proyek Non-WhatsApp (Profil `generic`)

Semua asumsi proyek diatur oleh `app_profile.mjs` + `app_config.json`. Ada dua profil bawaan:

| Aspek | `whatsapp-bot` (default) | `generic` |
|---|---|---|
| Layanan primer | `bot-wa.service` | `sv-app.service` |
| Kode aplikasi | Runtime bot WA (35 file) | Harness + source proyek dari `runtime.sourceDir` |
| State snapshot | `.env`, `auth_info_baileys/creds.json`, `insta_state`, `workspace`, file JSON | Sesuai `state.files` / `requiredFiles` / `extraDirs` proyek |
| PostgreSQL | Wajib, 11 tabel | Opsional (`postgres.required` / `tables`) |
| Sidecar OpenCode | Ya (`opencode-web.service`) | Tidak |
| Heartbeat siap | `waConnected === true` | `appConnected === true` (proses hidup / `run.healthUrl` ok) |

### Cara memilih profil & konfigurasi

- Profil dibaca dari `app_profile.mjs` saat supervisor/runner dijalankan. ID profil di luar `whatsapp-bot`/`generic` ditolak.
- Urutan pencarian file konfigurasi:
  1. `--config FILE` (supervisor/`app_runner`) atau env `SV_APP_CONFIG`;
  2. `<dataDir>/app_config.json` (di vps-bot: `/root/bot_wa/sv_runtime/app_config.json`);
  3. `<dir>/app_config.json` (di node: direktori aplikasi, mis. `/data/home/app/app_config.json`).
- Env `SV_APP_PROFILE=generic` dapat memaksa pemilihan profil (mis. tanpa file config). Jika tidak ada config dan env, profil default `whatsapp-bot` dipakai.
- Contoh lengkap: [`templates/app_config.generic.example`](templates/app_config.generic.example), [`examples/telegram-bot/app_config.json`](examples/telegram-bot/app_config.json), [`examples/webhook-api/app_config.json`](examples/webhook-api/app_config.json).

### Field penting `app_config.json`

- `profile`: `whatsapp-bot` atau `generic`.
- `primaryService`: nama systemd unit layanan primer (default `bot-wa` / `sv-app`).
- `requireConnected`: bila `true`, heartbeat harus melaporkan aplikasi siap sebelum rotasi dianggap sukses.
- `state`: `files`, `requiredFiles`, `authDir`, `requireAuthCreds`, `extraDirs` (`{"nama":"/path/absolut/di-node"}`), `dashboardUsers`, `allowNoVault`, `allowEmpty`, `prePackCommand`, `postExtractCommand`.
- `runtime`: `mode` (`list`/`auto`), `files`, `requiredFiles`, `entry`, `docFiles`, `sourceDir` (sumber proyek di vps-bot; untuk `generic` default relatif `app` → `/root/bot_wa/app`, contoh memakai `/root/bot_wa_app`).
- `checks`: `deps` (paket npm proyek), `toolChecks` (`{"nama":{"type":"command","command":"python3","args":["--version"]}}`), `requiredTools`.
- `run`: `command` (string shell atau array argv, mis. `["python3","bot.py"]`), `cwd`, `env`, `healthUrl`, `healthIntervalMs`, `gracefulStopMs`, `loadDotEnv` (memuat `.env` ke env proses).
- `node`: `dir` (direktori aplikasi di node, default `/data/home/app`) dan `tmpDir` (default `/data/tmp`).
- `sidecar.opencode`: `true` hanya untuk profil WhatsApp.

> **Jangan pernah menaruh password, token, API key, atau secret lain di `app_config.json`.**
> Semua secret proyek disimpan di `.env` (masuk snapshot vault terenkripsi) atau env layanan.

### Ringkasan langkah proyek baru (`generic`)

1. **Siapkan proyek di vps-bot**, mis. `/root/bot_wa_app` berisi kode proyek + `app_config.json` (lihat `examples/`). Untuk proyek Node dengan `package.json`, installer node akan menjalankan `npm ci`/`npm install`; dependency sistem lain pasang manual di node atau lewat `checks.requiredTools`.
2. **Aktifkan profil generic di vps-bot**: salin `app_config.json` ke `/root/bot_wa/sv_runtime/app_config.json` (mode 600) sebelum/ sesudah instalasi vps-bot, atau sertakan `--app-config FILE` saat menjalankan `install-vps-bot.sh`.
3. **Instal node dengan profil generic** (di tiap VM Instabox):
   ```bash
   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh \
     | bash -s -- --app-profile generic --app-dir /data/home/app \
         --vps-bot-pubkey "ssh-ed25519 AAAA..."
   ```
   Opsi tambahan installer node:
   - `--app-config FILE` menyalin `app_config.json` proyek ke direktori aplikasi node (mode 600);
   - `--app-src DIR` menyalin source proyek lokal ke node (tanpa `.env`, `.git`, `node_modules`, `auth_info_baileys`, `staging`, `sv_runtime`); khusus `--app-profile generic`.
4. **Seed vault awal** (di vps-bot) dari direktori seed berisi state proyek (mis. `.env`, `data.json`):
   ```bash
   bash /root/bot_wa/scripts/seed-vault.sh /root/seed_app --config /root/bot_wa/sv_runtime/app_config.json
   ```
   Tanpa `--config`, skrip memakai `/root/bot_wa/sv_runtime/app_config.json` lebih dulu, lalu `app_config.json` di direktori seed. Validasi `.env`/auth mengikuti profil.
5. **Jalankan/restart supervisor di vps-bot** (`rc-service sv-supervisor restart` atau restart layanan bila baru memasang). Supervisor akan:
   - sinkronisasi `app_config.json` ternormalisasi + file runtime (harness + source proyek dari `runtime.sourceDir`) ke node;
   - memulihkan snapshot vault terbaru ke node aktif;
   - menulis `node_config.json` (lease, token, tunnel) dan menyalakan `sv-app.service`;
   - memantau heartbeat `appConnected`; bila gagal melewati `waDownGraceMs` (default 5 menit), failover otomatis ke node standby.

> Catatan: `runtime.sourceDir` dan daftar file runtime dibangun saat supervisor mulai. Setelah mengubah `runtime.sourceDir`, `primaryService`, atau field profil penting lain di `app_config.json`, **restart `sv-supervisor`** agar perubahan berlaku. Sinkronisasi `app_config.json` ternormalisasi ke node berikutnya berjalan otomatis (sebelum pack/extract dan periodik tiap 60 detik).

Contoh langkah detail tersedia di [`examples/telegram-bot/README.md`](examples/telegram-bot/README.md) dan [`examples/webhook-api/README.md`](examples/webhook-api/README.md).

---

## 🤖 Cara Cepat Pakai via Opencode AI

Anda dapat menginstal sistem ini **sepenuhnya lewat Opencode AI** dengan **satu prompt**. Berikut langkahnya:

### Langkah 1: Pastikan Opencode sudah terpasang & terhubung ke akun GitHub

```bash
npm i -g opencode
opencode --auth
```

### Langkah 2: Jalankan prompt satu baris berikut di terminal VPS Kontrol (Alpine/Debain) sebagai root

```bash
opencode --run 'bash -c "$(curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/ops-auto-install.sh --)" --profile whatsapp-bot'
```

Atau untuk profil **generic** (proyek lain):

```bash
opencode --run 'bash -c "$(curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/ops-auto-install.sh --)" --profile generic'
```

### Langkah 3: Isi data di Opencode (hanya 2 langkah)

1. **Buka file konfigurasi Instabox Keys**:
   ```
   open opencode://edit?/root/bot_wa/sv_runtime/instabox_keys.json
   ```
   Ganti isinya dengan API key Anda:
   ```json
   {"vps-insta":"ibk_KEY_ANDA","vps-insta-2":"ibk_KEY_ANDA_2","vps-insta-3":"ibk_KEY_ANDA_3","vps-insta-4":"ibk_KEY_ANDA_4"}
   ```

2. **Isi file .ssh/config** (atau buat baru):
   ```
   open opencode://edit?~/.ssh/config
   ```
   Tambahkan host untuk setiap Instabox (sesuaikan username & hostname Anda):
   ```
   Host vps-insta
       HostName INSTABOX_IP_1
       User ibssh_u1
       IdentityFile ~/.ssh/id_ed25519

   Host vps-insta-2
       HostName INSTABOX_IP_2
       User ibssh_u2
       IdentityFile ~/.ssh/id_ed25519
   ...
   ```
   *(Gunakan cara lain: jalankan `opencode --run "sudo bash /root/bot_wa/scripts/set-ssh-users.sh ibssh_u1 ibssh_u2 ibssh_u3 ibssh_u4"`)*

### Langkah 4: Run semua konfigurasi selesai

Di Opencode, jalankan perintah berikut:

**Untuk WhatsApp (profil default):**
```bash
# 1. Buat .env seed
echo 'DATABASE_URL=postgres://botwa:YOUR_PASSWORD@127.0.0.1:15432/botwa
GEMINI_API_KEY=YOUR_GEMINI_KEY' > /root/seed_bot/.env

# 2. Pair WhatsApp
node /root/bot_wa/scripts/pair-whatsapp.mjs --dir /root/seed_bot --phone 628xxxxxxxx

# 3. Seed vault
bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot

# 4. Mulai supervisor
rc-service sv-supervisor start
```

**Untuk proyek generic (contoh Telegram/webhook):**
```bash
# 1. Salin contoh app_config
cp /root/bot_wa/templates/app_config.generic.example /root/bot_wa_app/app_config.json
# Edit: ubah runtime.sourceDir, run.command, state.files sesuai proyek Anda

# 2. Buat seed (tanpa auth WA)
echo 'DATABASE_URL=postgres://botwa:YOUR_PASSWORD@127.0.0.1:15432/botwa' > /root/seed_app/.env
bash /root/bot_wa/scripts/seed-vault.sh /root/seed_app --config /root/bot_wa_app/app_config.json

# 3. Start supervisor
rc-service sv-supervisor start
```

### Langkah 5: Monitor & verifikasi

```bash
# Di vps-bot
rc-service sv-supervisor status
tail -f /var/log/sv-supervisor.log

# Di web dashboard (setelah tunnel aktif)
https://your-subdomain.trycloudflare.com/dashboard
```

---

## 🔒 Keamanan & Praktik Terbaik

- **Zero Hardcoded Secrets**: Tidak ada password basis data, API key Instabox, token Gemini, maupun private key SSH yang disimpan di dalam repositori kode, `app_config.json`, atau log. Semua file sensitif dibuat secara dinamis di server dengan izin akses ketat (`chmod 600`).
- **Enkripsi Vault AES-256-GCM**: Arsip snapshot state disimpan dalam bentuk terenkripsi menggunakan kunci rahasia lokal (`vault.key`) di `vps-bot`.
- **Self-Fencing**: Mekanisme lease guard memastikan tidak ada dua instance aplikasi yang aktif bersamaan di pool yang sama, mencegah duplikasi sesi (mis. multi-login WhatsApp).
- **Snapshot Allow-List**: `state_snapshot.mjs` hanya memasukkan/mengekstrak path yang diizinkan profil, menolak path traversal, symlink/hardlink, dan entri asing di arsip.

---

## 📚 Dokumentasi Lanjutan
- [Arsitektur Sistem & Skema Profil](docs/ARSITEKTUR.md)
- [Panduan Operasional & Troubleshooting](docs/OPERASIONAL.md)
- [Kebijakan Keamanan](docs/KEAMANAN.md)

---
© 2026 `etgn/rotasi_vps`. Licensed under ISC.
