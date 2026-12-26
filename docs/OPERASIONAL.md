# Panduan Operasional & Troubleshooting

Panduan ini berisi langkah pemeliharaan rutin, pemantauan, pemakaian profil universal, dan pemecahan masalah untuk sistem `etgn/rotasi_vps`.

---

## 1. Memeriksa Status Layanan

### Di VPS Kontrol (`vps-bot` — Alpine / OpenRC)

```bash
# Status layanan inti
rc-service sv-supervisor status
rc-service sv-realtime status
rc-service sv-tunnel status
rc-service sv-agent status
rc-service postgresql status

# Log supervisor / tunnel / realtime
tail -f /var/log/sv-supervisor.log
tail -f /var/log/sv-supervisor.err
tail -f /var/log/sv-tunnel.log
tail -f /var/log/sv-realtime.err

# Verifikasi vault & profil aplikasi efektif
node /root/bot_wa/sv_vault_cli.js verify
ls -l /root/bot_wa/sv_runtime/app_config.json
```

Cek profil yang sedang dipakai supervisor (default `whatsapp-bot` bila tidak ada config/env):

```bash
node --input-type=module -e '
import { loadAppProfile } from "/root/bot_wa/app_profile.mjs";
const a = loadAppProfile({ dataDir: "/root/bot_wa/sv_runtime", dir: "/root/bot_wa" });
console.log({ profile: a.profile, service: a.primaryService, nodeDir: a.node.dir, sourceDir: a.runtime.sourceDir, run: a.run.command });
'
```

### Di Node Pekerja Instabox (`vps-insta` s.d. `4` — Debian / systemd)

```bash
# Layanan umum
sudo systemctl status sv-agent
sudo systemctl status bot-wa          # profil whatsapp-bot
sudo systemctl status opencode-web    # profil whatsapp-bot (jika aktif)
sudo systemctl status sv-app          # profil generic

# Log aplikasi
sudo journalctl -u bot-wa -f          # whatsapp-bot
sudo journalctl -u sv-app -f          # generic
sudo journalctl -u sv-agent -f

# Verifikasi state & dependency node (generic)
cd /data/home/app && TMPDIR=/data/tmp node state_snapshot.mjs info --dir /data/home/app
```

Catatan: `bot-wa`, `opencode-web`, dan `sv-app` sengaja **disabled** saat boot. Layanan tersebut dikendalikan supervisor (start/stop) sesuai pemegang lease.

---

## 2. Perintah Manajemen Manual

- **Memicu rotasi manual ke node tertentu** (memakai config yang sama dengan layanan supervisor):
  ```bash
  node /root/bot_wa/cold_supervisor.js rotate vps-insta-2
  # opsional: --config /path/app_config.json --profile generic --data-dir /root/bot_wa/sv_runtime
  ```
- **Memeriksa status vault**:
  ```bash
  node /root/bot_wa/sv_vault_cli.js verify
  ```
- **Melihat daftar mesin Instabox & Machine ID**:
  ```bash
  node /root/bot_wa/scripts/instabox-machines.mjs
  ```
- **Memperbarui user SSH Instabox di `vps-bot`**:
  ```bash
  sudo bash /root/bot_wa/scripts/set-ssh-users.sh ibssh_u1 ibssh_u2 ibssh_u3 ibssh_u4
  ```
- **Seeding vault awal (WhatsApp)**:
  ```bash
  sudo bash /root/bot_wa/scripts/seed-vault.sh /root/seed_bot
  ```
- **Seeding vault awal (proyek generic)**:
  ```bash
  sudo bash /root/bot_wa/scripts/seed-vault.sh /root/seed_app \
    --config /root/bot_wa/sv_runtime/app_config.json
  # tanpa --config: skrip memakai /root/bot_wa/sv_runtime/app_config.json lebih dulu,
  # lalu <seed_dir>/app_config.json. Argumen kedua opsional: file tar output eksplisit.
  ```
- **Melihat opsi installer**:
  ```bash
  bash /root/bot_wa/scripts/seed-vault.sh --help
  # di repo/checkout lokal atau via curl:
  curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh | bash -s -- --help
  ```
- **Mengaktifkan/mengganti profil di vps-bot tanpa instal ulang**:
  1. Siapkan `app_config.json` proyek (profil `whatsapp-bot` atau `generic`), lalu salin ke `/root/bot_wa/sv_runtime/app_config.json` (mode 600, tanpa secret).
  2. Restart supervisor agar manifest profil/runtime dibangun ulang:
     ```bash
     rc-service sv-supervisor restart
     ```
  3. Kembali ke profil WhatsApp bawaan: hapus/rename `/root/bot_wa/sv_runtime/app_config.json` (dan `app_config.json` di `/root/bot_wa` bila ada), lalu restart `sv-supervisor`.

---

## 3. Menjalankan Proyek Non-WhatsApp (Profil `generic`)

Ringkasan alur (contoh siap pakai ada di `examples/telegram-bot/` dan `examples/webhook-api/`):

1. **Siapkan proyek + konfigurasi di vps-bot**
   - Letakkan source proyek di `/root/bot_wa_app` (atau path lain) dan arahkan `runtime.sourceDir` ke path tersebut.
   - Buat `app_config.json` (mulai dari `templates/app_config.generic.example` atau contoh di `examples/`):
     - `profile: "generic"`, `primaryService: "sv-app"`, `node.dir: "/data/home/app"`;
     - `run.command` (string shell atau array argv, mis. `["python3","bot.py"]`), `run.healthUrl` bila ada endpoint kesehatan;
     - `state.files`/`requiredFiles` dan `extraDirs` untuk state yang harus ikut snapshot;
     - `checks.deps`/`requiredTools` untuk dependency yang wajib ada di node.
   - Tanpa secret di `app_config.json` — isi `.env` di direktori seed untuk masuk vault.
2. **Instal VPS kontrol** (bila baru): sertakan `--app-config FILE` pada `install-vps-bot.sh`, atau salin manual ke `/root/bot_wa/sv_runtime/app_config.json`.
3. **Instal 4 node dengan profil generic**:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/etgn/rotasi_vps/main/scripts/install-node.sh \
     | bash -s -- --app-profile generic --app-dir /data/home/app \
         --vps-bot-pubkey "ssh-ed25519 AAAA..."
   ```
   - `--app-config FILE` opsional menyalin config proyek ke direktori aplikasi node (mode 600).
   - `--app-src DIR` opsional menyalin source proyek lokal ke node (tanpa `.env`, `.git`, `node_modules`, `auth_info_baileys`, `staging`, `sv_runtime`). Jika source sudah ada di vps-bot (`runtime.sourceDir`), supervisor akan menyinkronkannya otomatis.
   - Jika `package.json` ada di direktori aplikasi node, installer menjalankan `npm ci`/`npm install --omit=dev`.
4. **Seed vault** dengan state awal (`.env`, file state) memakai `seed-vault.sh <dir> --config ...` seperti di bagian 2.
5. **Restart supervisor** (`rc-service sv-supervisor restart`), lalu pantau log `/var/log/sv-supervisor.log` dan `journalctl -u sv-app -f` di node aktif.
6. **Kembali ke node WA**: jalankan ulang `install-node.sh` di node dengan `--app-profile whatsapp-bot` (default), dan ganti/hapus config profil di vps-bot lalu restart supervisor.

Catatan penting:

- `runtime.sourceDir` (beserta daftar file runtime) dibangun saat supervisor start. Setelah mengubah `runtime.sourceDir`, `primaryService`, `state`, atau field profil lain di vps-bot, **restart `sv-supervisor`**. Supervisor menyinkronkan `app_config.json` ternormalisasi ke node secara otomatis (sebelum pack/extract dan periodik tiap 60 detik), sehingga node mengikuti profil terbaru setelah restart.
- Untuk heartbeat kesiapan generik:
  - tanpa `run.healthUrl`, aplikasi dianggap terhubung (`appConnected=true`) begitu proses berhasil dijalankan;
  - dengan `run.healthUrl`, `appConnected` mengikuti hasil HTTP 2xx; kegagalan terus-menerus melewati `waDownGraceMs` (default 5 menit) memicu failover;
  - template generic menyalakan `requireConnected: true`; bawaan internal profil `generic` adalah `false`.

---

## 4. Troubleshooting Umum

1. **Node Gagal Start / Cooldown Terus**
   - Penyebab: Instabox mencapai batas kuota Free Plan harian atau mesin gagal start.
   - Solusi: Supervisor otomatis berotasi ke node cadangan sehat. Pastikan minimal 2 dari 4 VM Instabox aktif/kuotanya cukup. Cek `/var/log/sv-supervisor.log` untuk pesan `cooldown sampai ...`.
2. **Koneksi PostgreSQL Ditolak (profil WhatsApp atau generic `postgres.required=true`)**
   - Penyebab: tunnel SSH port 15432 belum tersambung atau password basis data di `.env` tidak sinkron.
   - Solusi: periksa log `pg_tunnel.js`/`pg_db.js` di node, verifikasi `DATABASE_URL=postgres://botwa:<password>@127.0.0.1:15432/botwa`, dan jalankan ulang `install-vps-bot.sh` untuk menyelaraskan role/password basis data. Seed WA wajib memakai port tunnel `15432`, bukan `5432`.
3. **WhatsApp Terputus / Sesi Invalid**
   - Penyebab: sesi Baileys kedaluwarsa atau terjadi multi-login.
   - Solusi: lakukan pairing ulang dengan `pair-whatsapp.mjs`, lalu seed ulang vault dengan `seed-vault.sh`. Pastikan tidak ada bot lain memakai nomor yang sama.
4. **Profil Tidak Dikenal / Config Tidak Terbaca**
   - Gejala: supervisor/runner gagal dengan pesan `profil tidak dikenal: ...` atau `file SV_APP_CONFIG tidak ditemukan`.
   - Solusi: gunakan hanya `whatsapp-bot` atau `generic`; periksa path `--config`/`SV_APP_CONFIG` dan lokasi standar (`/root/bot_wa/sv_runtime/app_config.json`, `<appDir>/app_config.json`). Pastikan JSON valid.
5. **Aplikasi Generic Tidak Siap / Terus Failover**
   - Periksa `sudo journalctl -u sv-app -f` di node aktif: pastikan `run.command` benar, interpreter/dependency tersedia, dan `run.cwd` ada.
   - Jalankan `state_snapshot.mjs info` di node untuk memastikan `profile`, `dirWritable`, `tmpWritable`, `requiredOk`, `tools`, dan `deps` sesuai.
   - Bila memakai `run.healthUrl`, uji URL dari node (mis. `curl -fsS http://127.0.0.1:8080/health`); periksa `healthIntervalMs`.
   - Untuk debug lokal tanpa lease (hanya saat layanan supervisor sedang menghentikan/menonaktifkan node): `node /data/home/app/app_runner.mjs --dir /data/home/app --no-lease`; hentikan dengan Ctrl+C setelah selesai.
   - Ingat: `sv-app.service` sengaja disabled; wajar bila `systemctl status sv-app` nonaktif saat node standby. Supervisor akan menyalakannya setelah menulis `node_config.json` + lease.
6. **Secret Tidak Ikut Terbawa ke Node / Vault**
   - Secret harus ada di `.env` atau file state yang tercantum di `state.files`/`requiredFiles`, lalu dimasukkan ke vault lewat `seed-vault.sh`. `--app-src` sengaja mengecualikan `.env`; jangan menaruh token di `app_config.json`.
7. **Perubahan Config Proyek Belum Terlihat di Node**
   - Perubahan `app_config.json` disinkronkan supervisor secara otomatis (maks. ±60 detik atau sebelum pack/extract) setelah supervisor memuat profil yang sama. Perubahan `runtime.sourceDir`/daftar file baru berlaku setelah `rc-service sv-supervisor restart` di vps-bot.
8. **Seed Vault Gagal Karena File Wajib Hilang**
   - Ikuti pesan error: profil WhatsApp mewajibkan `.env` (port 15432) + `auth_info_baileys/creds.json`; profil generic mengikuti `state.requiredFiles` dan aturan `.env` bila `postgres.required`/`tables`/`dashboardUsers` dipakai. Tambahkan file yang kurang atau perbaiki `app_config.json`.
