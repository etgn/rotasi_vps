# Arsitektur Sistem Rotasi VPS & Supervisor Instabox

Dokumen ini menjelaskan komponen teknis, profil aplikasi, alur kerja, dan skema konfigurasi **`etgn/rotasi_vps`**.

---

## 1. Komponen Utama

### A. Control Plane (`vps-bot`)

- **Supervisor (`cold_supervisor.js`)**: Berjalan di latar belakang OpenRC (`sv-supervisor`). Memantau kesehatan node aktif, mengelola masa aktif shift (default 5,5 jam), memicu snapshot periodik, mendeteksi kegagalan/cooldown, serta mengeksekusi rotasi dan failover otomatis.
- **Profil Aplikasi (`app_profile.mjs`)**: Sumber tunggal dua profil bawaan (`whatsapp-bot`, `generic`) dan normalisasi `app_config.json`. Menentukan nama layanan primer, direktori node, file state/runtime, dependency, PostgreSQL, heartbeat, dan sidecar OpenCode. Profil tak dikenal ditolak.
- **PostgreSQL 18 (`vps-bot:5432`)**: Basis data relasional terpusat. Akses TCP dibatasi hanya loopback dan koneksi tunnel dari node aktif. Dipakai wajib oleh profil `whatsapp-bot`; opsional untuk `generic` (`postgres.required` / `postgres.tables`).
- **Vault Terenkripsi (`sv_vault.js`, `sv_vault_cli.js`)**: Riwayat revisi arsip tarball state dengan enkripsi `aes-256-gcm` dan kunci lokal `vault.key` (tidak pernah dikirim ke node).
- **Realtime & Dashboard (`sv_realtime.js`, `sv_tunnel.js`, `sv_dashboard.html`)**: Server WebSocket/metrik, Cloudflare Quick Tunnel, autentikasi dashboard, dan pengiriman kartu interaktif `.sv`. Endpoint internal menerima heartbeat aplikasi dari node dengan token node.

### B. Worker Pool (`vps-insta` s.d. `vps-insta-4`)

- **Runner Universal (`app_runner.mjs`)**: Dijalankan oleh systemd sebagai proses utama layanan proyek. Menunggu lease valid sebelum menjalankan aplikasi, mengirim heartbeat (`lease_guard.mjs`), memantau kesehatan aplikasi, dan menghentikan proses group aplikasi saat lease dicabut/digantikan (*self-fence*).
- **Lease Guard (`lease_guard.mjs`, shim `lease_guard.js`)**: Heartbeat ke `/internal/bot/heartbeat` via tunnel HTTPS. Payload generik memuat `appConnected`/`appConnectedAt` + `appProfile`; alias lama `waConnected`/`waConnectedAt` tetap dikirim dan diterima. Jika lease dicabut atau supervisor tak terjangkau melebihi `leaseGraceMs` (45 detik), aplikasi dihentikan.
- **Snapshot Universal (`state_snapshot.mjs`, `snapshot_transfer.mjs`)**: `pack`, `extract`, dan `info` state berdasarkan profil; transfer arsip terenkripsi lewat tunnel HTTPS.
- **Profil `whatsapp-bot`**: `index.js` (Baileys), worker Python (`/data/workspace/videoworker`, venv `/data/home/venv`), dan peladen `opencode-web.service` (`127.0.0.1:4096`).
- **Profil `generic`**: source proyek apa pun (Node, Python, Go, shell, webhook/API) dijalankan `run.command` pada `sv-app.service`; `worker/venv` milik bot WA tidak dipasang.

---

## 2. Profil Aplikasi & Skema `app_config.json`

Profil dibaca oleh supervisor (vps-bot), `app_runner.mjs`, dan `state_snapshot.mjs` di node. Tanpa konfigurasi, profil default adalah `whatsapp-bot`.

### Resolusi profil

1. File konfigurasi dicari berurutan: `--config FILE` / opsi `appConfigPath` → env `SV_APP_CONFIG` → `<dataDir>/app_config.json` → `<dir>/app_config.json`.
   - Di vps-bot: `/root/bot_wa/sv_runtime/app_config.json`, lalu `/root/bot_wa/app_config.json`.
   - Di node: `<appDir>/app_config.json` (mis. `/data/home/app/app_config.json`).
2. Profil dipilih dari ID eksplisit (`--profile` atau env `SV_APP_PROFILE`) → field `profile` di file → default `whatsapp-bot`. ID selain `whatsapp-bot`/`generic` ditolak.
3. File JSON digabung (deep merge) di atas profil bawaan lalu dinormalisasi dan divalidasi ketat (path, nama service, URL, tipe field).

### Perbandingan profil bawaan

| Field/Perilaku | `whatsapp-bot` | `generic` |
|---|---|---|
| `primaryService` | `bot-wa` | `sv-app` |
| `node.dir` / `tmpDir` | `/data/home/bot_wa` / `/data/tmp` | `/data/home/app` / `/data/tmp` |
| `requireConnected` | `true` | `false` (template contoh `true`) |
| `postgres.required` | `true` | `false` |
| `postgres.tables` | 11 tabel bot | `[]` |
| `state.files` | `.env`, `users.json`, `groups.json`, `sv_speed_cache.json` | `[".env"]` |
| `state.requiredFiles` | `.env` | `[]` |
| `state.authDir` / `requireAuthCreds` | `auth_info_baileys` / `true` | `null` / `false` |
| `state.extraDirs` | `insta_state → /data/home/insta_state`, `workspace → /data/workspace` | `{}` |
| `state.dashboardUsers` | `true` | `false` |
| `state.allowNoVault` / `allowEmpty` | `false` / `false` | `true` / `true` |
| `runtime.mode` | `list` (35 file runtime WA) | `auto` (discovery source proyek + harness) |
| `runtime.requiredFiles` | `state_snapshot.mjs`, `index.js` | 5 file harness |
| `runtime.sourceDir` | `""` (pakai `MODULE_DIR`) | `app` → `/root/bot_wa/app` (contoh memakai `/root/bot_wa_app`) |
| `runtime.docFiles` | `aturan.md`, `ingatan.md`, `roadmap.md`, `log.md` | `[]` |
| `run.command` | dikendalikan `index.js` | wajib diisi proyek, mis. `["python3","bot.py"]` |
| `sidecar.opencode` | `true` | `false` |

### Skema lengkap field

- `version` (`1`), `profile` (`whatsapp-bot`|`generic`), `name`, `primaryService` (nama unit systemd, `[A-Za-z0-9_.@-]`), `requireConnected` (boolean).
- `postgres`: `required` (boolean), `tables` (array nama tabel valid; kredensial dari `.env`).
- `state`:
  - `files`: daftar path relatif file state yang ikut snapshot (mis. `.env`, `data.json`, `conf/settings.json`);
  - `requiredFiles`: subset wajib ada setelah extract (otomatis ditambahkan ke `files`);
  - `authDir`: nama direktori auth relatif sederhana (mis. `auth_info_baileys`) atau `null`;
  - `requireAuthCreds`: bila `true`, `<authDir>/creds.json` wajib ada & valid;
  - `extraDirs`: objek `{"namaRelatif":"/path/absolut/di-node"}` untuk direktori state tambahan (mis. `workspace`, `insta_state`, `assets`);
  - `dashboardUsers`: bila `true`, sinkronisasi cache pengguna dashboard;
  - `allowNoVault`: izinkan pack saat belum ada vault (bootstrap);
  - `allowEmpty`: izinkan arsip tanpa file state;
  - `prePackCommand`, `postExtractCommand`: perintah shell opsional sebelum pack / sesudah extract di node.
- `runtime`:
  - `mode`: `list` (daftar tetap `runtime.files`) atau `auto` (discovery file proyek dari `runtime.sourceDir` + `runtime.files` eksplisit);
  - `files`, `requiredFiles`, `entry`, `docFiles` (dokumen `.md` yang dibersihkan dari node), `sourceDir` (absolut, atau relatif terhadap direktori modul vps-bot).
- `checks`: `deps` (paket npm yang harus terpasang di node), `toolChecks` (`{ "python3": { "type":"command", "command":"python3", "args":["--version"] } }`), `requiredTools` (default semua key `toolChecks`).
- `run`: `command` (string shell `/bin/sh -c` atau array argv), `cwd` (relatif terhadap direktori aplikasi atau absolut), `env` (map string tambahan), `healthUrl` (opsional `http(s)://...`), `healthIntervalMs` (min 1000), `gracefulStopMs` (1000–60000), `loadDotEnv` (memuat `.env` ke env proses).
- `node`: `dir` (direktori aplikasi absolut di node), `tmpDir` (TMPDIR absolut di node).
- `sidecar.opencode`: aktifkan pengelolaan `opencode-web.service` + checkpoint DB.

Semua field dinormalisasi sebelum dikirim ke node sebagai `app_config.json` (mode 600) dan tidak boleh memuat secret.

---

## 3. Snapshot State Universal

`state_snapshot.mjs` menjalankan `pack`, `extract`, dan `info` di node berdasarkan profil:

- **Allow-list arsip**: hanya path yang diizinkan (`state.files`, `authDir`, `extraDirs`, file runtime/doc yang relevan) yang boleh masuk/keluar arsip. Path absolut, `..`, symlink/hardlink, dan entri asing ditolak.
- **Mode merge vs replace**:
  - Direktori `workspace` WA (`state.extraDirs.workspace`) diekstrak secara *merge* (file lokal yang tidak ada di arsip dipertahankan, perilaku lama);
  - `insta_state` dan file state lain diganti secara atomik dari arsip;
  - File state bertingkat (mis. `conf/settings.json`) didukung beserta direktori induknya.
- **`extraDirs`**: direktori tambahan di node (mis. aset/media) dipack relatif terhadap root aplikasi dan diekstrak ke target absolut yang dikonfigurasi; target dibersihkan/diganti sesuai state arsip.
- **`info`**: melaporkan profil, status file state & `requiredOk`, `.env`, auth, dependency npm, tool, PostgreSQL, dan writability direktori/tmp. Supervisor memakai `info` untuk `verifyNodeReady`.
- **Transfer**: `snapshot_transfer.mjs` mengunggah/mengunduh arsip terenkripsi (AES-256-GCM) melalui tunnel HTTPS dengan verifikasi SHA-256 dan ukuran; kunci snapshot berasal dari `node_config.json` yang ditulis supervisor.

---

## 4. Alur Siklus Hidup & Rotasi

1. **Bootstrap & Recovery**:
   - Supervisor memilih kandidat node (urutan round-robin dari node terakhir/`preferred`), menyalakan mesin via REST API Instabox, menyinkronkan file runtime + `app_config.json` ternormalisasi, memulihkan snapshot valid terbaru dari vault, memverifikasi state, mengeluarkan lease (`epoch` naik), menulis `node_config.json` (token, tunnel, lease), lalu menyalakan layanan primer.
   - Untuk `generic`, supervisor menyalakan `sv-app.service`; `app_runner.mjs` menunggu lease valid lalu menjalankan `run.command`.
   - Jika heartbeat siap tidak muncul sebelum `botStartTimeoutMs`, percobaan node itu dihentikan dan supervisor mencoba kandidat lain; bila semua gagal, recovery dijadwalkan ulang (`recoveryRetryMs`).
2. **Operasi Normal & Heartbeat**:
   - Aplikasi mengirim heartbeat tiap ±5 detik. Supervisor mencocokkan `nodeId`, `leaseId`, `epoch`, dan `lastSeenAt`, lalu menilai kesiapan:
     - `whatsapp-bot`: `waConnected === true` (juga menerima `appConnected === true`);
     - `generic`: `appConnected === true` (dari status proses / hasil `run.healthUrl`; `waConnected` tetap diterima sebagai alias).
   - Jika `requireConnected` dan status tidak siap melewati `waDownGraceMs` (default 5 menit), supervisor memicu failover.
   - Tick periodik juga melakukan probe SSH (`systemctl is-active`, uptime, cooldown detection), sinkronisasi `app_config.json` bila berubah (hash check, periodik 60 detik), dan snapshot periodik (~30 detik, change-detected via fingerprint).
3. **Rotasi Berkala (shift default 5,5 jam)**:
   - Kandidat disiapkan: mesin dinyalakan, runtime node aktif disinkronkan ke kandidat dan diverifikasi identik (`verifyRuntimeMirror`), baseline snapshot diambil dan dipulihkan ke kandidat.
   - Cutover: lease dicabut (epoch naik), layanan lama dihentikan (self-fence bila perlu), checkpoint/stop sidecar OpenCode bila aktif, snapshot final diambil, dipulihkan ke kandidat, lease baru diterbitkan, `node_config.json` ditulis, layanan primer dinyalakan dan heartbeat siap ditunggu.
   - Bila tahap mana pun gagal, supervisor melakukan **rollback** ke node lama dengan lease baru; bila rollback juga gagal, masuk mode recovery.
4. **Failover Otomatis**:
   - Dipicu heartbeat hilang/basi, cooldown, SSH offline, atau `appConnected`/`waConnected` mati melewati grace.
   - Snapshot darurat node lama diambil (fallback ke snapshot vault terakhir bila gagal), lease dicabut, layanan lama dihentikan, lalu recovery ke kandidat sehat berikutnya. Node lama ditandai `STANDBY` atau `COOLDOWN`.

---

## 5. Sinkronisasi Konfigurasi & Runtime

- **`app_config.json`**: supervisor menulis versi ternormalisasi ke `<node.dir>/app_config.json` (mode 600) sebelum pack/extract dan periodik, sehingga `state_snapshot.mjs`/`app_runner.mjs` di node selalu memakai profil yang sama dengan supervisor. Perubahan profil di vps-bot memerlukan restart supervisor untuk berlaku pada manifest supervisor.
- **File runtime**:
  - Profil `whatsapp-bot`: daftar 35 file runtime (`runtime.mode=list`), fallback dari `/root/bot_wa`.
  - Profil `generic`: 5 file harness selalu disinkronkan (ditambah driver PostgreSQL bila profil memakai PostgreSQL); `runtime.mode=auto` memindai `runtime.sourceDir` untuk file proyek (mengecualikan `.env`, `.git`, `node_modules`, `auth_info_baileys`, `staging`, `sv_runtime`, `__pycache__`, media/log/db/secret, dengan batas ukuran/jumlah). File eksplisit di `runtime.files` selalu masuk daftar.
  - Sumber sinkronisasi adalah node aktif (hash dibandingkan via `sha256sum`), fallback ke salinan vps-bot bila file tidak ada di node aktif (wajib error untuk `runtime.requiredFiles`).
  - `runtimeManifest` dibangun sekali saat supervisor start; mengubah `runtime.sourceDir` atau daftar file memerlukan restart supervisor. Env `SV_RUNTIME_SOURCE_DIR` dapat meng-override untuk sesi berjalan.
- **Dokumen `.md`** (`runtime.docFiles`) hanya kanonik di vps-bot dan dihapus dari node saat sinkronisasi.

---

## 6. Mode Universal (`generic`) & Heartbeat

- Installer node profil `generic` memasang harness + `src/pg` ke `--app-dir` (default `/data/home/app`), opsional menyalin source proyek (`--app-src`, tanpa secret) dan `app_config.json` (`--app-config`), memasang dependency npm proyek bila ada `package.json`, serta unit `sv-app.service` (disabled — dikendalikan supervisor).
- `sv-app.service` menjalankan `node app_runner.mjs --dir <appDir>` dengan `TMPDIR=/data/tmp`.
- `app_runner.mjs`:
  - memuat profil dari `<appDir>/app_config.json` + `--config`/env;
  - memuat `.env` ke environment child bila `run.loadDotEnv` (default true);
  - menunggu lease valid (`waitForLease`), keluar bersih (exit 0) bila lease tidak tersedia agar tidak restart-loop;
  - menjalankan `run.command` sebagai process group terpisah; meneruskan SIGTERM/SIGINT;
  - memeriksa `run.healthUrl` secara berkala (atau menganggap hidup bila tanpa `healthUrl`) dan melaporkan `appConnected` ke heartbeat;
  - saat lease dicabut/digantikan atau grace heartbeat habis, menghentikan process group (SIGTERM lalu SIGKILL setelah `gracefulStopMs`) dan keluar.
- Heartbeat disimpan `sv_realtime.js` dengan field `appConnected`, `appConnectedAt`, `appProfile` serta alias `waConnected`, `waConnectedAt` demi kompatibilitas bot WhatsApp dan dashboard.

---

## 7. Keamanan Rantai Pasok & Rahasia

- `app_config.json`, template, dan contoh di repo tidak memuat secret; semua secret ada di `.env` (mode 600) yang ikut snapshot vault terenkripsi.
- `--app-src` mengecualikan `.env`, `.git`, `node_modules`, `auth_info_baileys`, `staging`, `sv_runtime`, file log/db/secret.
- `node_config.json` (token node, lease, kunci snapshot) ditulis supervisor via SSH dengan `umask 077` dan mode 600; token/API key Instabox dan `vault.key` tidak pernah dikirim ke node.
- Ekstraksi snapshot memakai allow-list ketat dan verifikasi SHA-256 sebelum/sesudah transfer.
