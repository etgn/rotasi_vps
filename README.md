# Rotasi VPS & Supervisor Instabox (`etgn/rotasi_vps`)

Sistem rotasi dan supervisor otomatis berarsitektur **cold-standby** untuk mengelola pool **4 VPS/VM Instabox** yang menjalankan Bot WhatsApp (Baileys) dan peladen OpenCode, dirancang khusus untuk menghadapi pembatasan durasi run (Free Plan / rotasi rutin) serta menjaga ketersediaan layanan 24/7 tanpa kehilangan state percakapan atau riwayat basis data.

---

## 📋 Jawaban Kebutuhan: Berapa VPS/VM yang Dibutuhkan?

Untuk menjalankan sistem ini secara optimal dan andal, Anda membutuhkan **5 unit mesin** (1 VPS Kontrol Utama + 4 VM Pekerja Instabox):

1. **1 Unit VPS Kontrol (vps-bot)** — *Control Plane & Hub*
   - **Fungsi**: Menjalankan supervisor cold-standby (`cold_supervisor.js`), basis data utama PostgreSQL 18 lokal, server realtime status (`sv_realtime.js`), Cloudflare Tunnel (`sv_tunnel.js`), serta penyimpanan vault terenkripsi AES-256-GCM. Tidak menjalankan bot WhatsApp secara langsung.
   - **Rekomendasi Spesifikasi**: Minimal 1 vCPU, 1 GB RAM, 15–20 GB Disk (Alpine Linux 3.24+ atau Debian 12/13 dengan OpenRC/systemd).
2. **4 Unit VM Pekerja Instabox (vps-insta, vps-insta-2, vps-insta-3, vps-insta-4)** — *Worker Pool*
   - **Fungsi**: Bergantian (cold-standby rotasi) menjadi node aktif yang menjalankan bot WhatsApp (`index.js`), worker video Python (`yt-dlp`, `ffmpeg`), serta peladen OpenCode (`opencode serve`).
   - **Rekomendasi Spesifikasi**: VM Instabox Free/Paid (minimal 2–4 vCPU, 4–8 GB RAM, 20 GB Disk SSD, Debian 13 Trixie, user `user` dengan sudo NOPASSWD).

---

## 🏛️ Arsitektur Sistem

1. **Cold-Standby Pool & Rotasi Berkala**:
   - Hanya **1 node pekerja yang aktif** (pemegang lease) pada satu waktu. Tiga node lainnya dalam keadaan *stopped/paused* (hemat sumber daya & mematuhi batasan Free Plan).
   - Rotasi otomatis dilakukan setiap **5,5 jam** (di bawah batas 6 jam/480 menit), atau lebih cepat jika node aktif mengalami cooldown/offline.
2. **Vault Terenkripsi (AES-256-GCM)**:
   - Setiap ~30 detik (atau saat failover/rotasi), state konsisten (`auth_info_baileys/creds.json`, `.env`, file state JSON) dipack dan disimpan ke vault terenkripsi di `vps-bot`. Kunci vault (`vault.key`) bersifat lokal dan **tidak pernah dikirim** ke Instabox.
3. **Tunnel PostgreSQL Aman**:
   - Basis data terpusat di PostgreSQL 18 `vps-bot`. Node Instabox yang sedang aktif membuka tunnel SSH lokal (`127.0.0.1:15432 → 127.0.0.1:5432`) secara otomatis via `pg_tunnel.js`.
4. **Lease Guard & Self-Fencing**:
   - Bot di node pekerja terus mengirim heartbeat lewat HTTPS tunnel. Jika lease dicabut, supervisor berpindah, atau koneksi terputus melebihi grace period (45 detik), bot akan melakukan self-fence (keluar otomatis) untuk mencegah duplikasi sesi WhatsApp.
5. **Dashboard Real-Time & Kartu `.sv`**:
   - Owner dapat memantau status semua VPS secara real-time via perintah `.sv` di WhatsApp (mengirim Rich Response HTML / kartu interaktif) atau melalui web dashboard yang dilindungi password owner (`/login`, `/dashboard`).

---

## 📂 Struktur Berkas Repository

```text
.
├── cold_supervisor.js       # Inti supervisor cold-standby & rotasi (di vps-bot)
├── sv_instabox_api.js       # Klien REST API Instabox (start, stop, status, machine ID dinamis)
├── sv_vault.js              # Manajemen vault snapshot terenkripsi AES-256-GCM
├── sv_vault_cli.js          # CLI manual untuk seeding dan verifikasi vault
├── sv_tunnel.js             # Manajer Cloudflare Quick Tunnel untuk dashboard .sv
├── sv_realtime.js           # Server realtime metrik, WebSocket, & autentikasi dashboard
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
├── lease_guard.js           # Penjaga lease & self-fencing bot di node worker
├── pg_db.js                 # Wrapper PostgreSQL async kompatibel SQLite + tunnel wait
├── pg_tunnel.js             # Manajer SSH local-forward port 15432 ke vps-bot
├── state_snapshot.mjs       # Alat pack & extract snapshot state bot (PostgreSQL + Auth)
├── snapshot_transfer.mjs    # Transfer snapshot terenkripsi lewat tunnel HTTPS
├── opencode-web.service     # Unit systemd peladen OpenCode V2
├── package.json             # Dependensi Node.js (baileys, better-sqlite3, ws, pino, dll)
├── package-lock.json        # Lockfile dependensi
├── src/
│   ├── rich.js              # Helper pengiriman Rich Response WhatsApp
│   └── pg/                  # Driver PostgreSQL native murni JavaScript (16 file)
├── worker/
│   ├── sodl.py              # Worker Python pengunduh media via yt-dlp
│   ├── autoclip.py          # Worker Python pemotong video otomatis (TikTok/Reels)
│   ├── stylemimic.py        # Worker Python tiru gaya video
│   └── requirements.txt     # Dependensi Python (yt-dlp, curl_cffi, requests, websockets)
├── keepalive/
│   ├── insta_keepalive.py   # Skrip Python pemelihara pool Instabox
│   └── insta_keepalive.sh   # Skrip shell cadangan keepalive
├── services/
│   ├── openrc/              # Unit layanan OpenRC untuk Alpine vps-bot (5 layanan)
│   └── systemd/             # Unit layanan systemd untuk Debian Instabox (3 layanan)
├── scripts/
│   ├── install-vps-bot.sh   # Installer otomatis vps-bot (Alpine + PostgreSQL 18)
│   ├── install-node.sh      # Installer otomatis node Instabox (Debian 13)
│   ├── pair-whatsapp.mjs    # Skrip pairing WhatsApp standalone (menghasilkan creds.json)
│   ├── seed-vault.sh        # Skrip pembungkus snapshot awal ke vault terenkripsi
│   ├── set-ssh-users.sh     # Skrip pengatur user SSH `ibssh_*` untuk 4 node
│   └── instabox-machines.mjs# Helper pencari Machine ID Instabox via API key
└── templates/               # Berkas templat konfigurasi (.env, keys, machine IDs, SSH)
```

---

## 🚀 Cara Instalasi & Penggunaan

### Langkah 1: Instalasi VPS Kontrol (`vps-bot`)
Jalankan perintah berikut di **VPS Kontrol** (Alpine Linux + OpenRC, sebagai `root`):

```bash
curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-vps-bot.sh | sudo bash
```
*Atau dengan opsi khusus (misal port SSH custom):*
```bash
sudo bash scripts/install-vps-bot.sh --vps-bot-port 22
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
*(Public key vps-bot tercetak di akhir instalasi `install-vps-bot.sh`).*

---

## 🔒 Keamanan & Praktik Terbaik

- **Zero Hardcoded Secrets**: Tidak ada password basis data, API key Instabox, token Gemini, maupun private key SSH yang disimpan di dalam repositori kode atau log. Semua file sensitif dibuat secara dinamis di server dengan izin akses ketat (`chmod 600`).
- **Enkripsi Vault AES-256-GCM**: Arsip snapshot state disimpan dalam bentuk terenkripsi menggunakan kunci rahasia lokal (`vault.key`) di `vps-bot`.
- **Self-Fencing**: Mekanisme lease guard memastikan tidak ada dua bot WhatsApp yang aktif bersamaan di pool yang sama, mencegah banned akibat *multi-login*.

---

## 📚 Dokumentasi Lanjutan
- [Arsitetur Sistem](docs/ARSITEKTUR.md)
- [Panduan Operasional & Troubleshooting](docs/OPERASIONAL.md)
- [Kebijakan Keamanan](docs/KEAMANAN.md)

---
© 2026 `etgn/rotasi_vps`. Licensed under ISC.
