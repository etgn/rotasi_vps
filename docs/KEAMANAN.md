# Kebijakan Keamanan (Security Policy)

Keamanan sistem **`etgn/rotasi_vps`** — baik profil `whatsapp-bot` maupun `generic` — dirancang dengan prinsip *Defense-in-Depth* dan *Zero-Trust Secrets Management*.

---

## 1. Aturan Ketat Pengelolaan Rahasia (Secrets)

- **JANGAN PERNAH** menuliskan nilai asli berikut ke dalam repositori, dokumen publik, `app_config.json`, contoh (`examples/`), commit git, maupun chat:
  - API Key Instabox (`ibk_...`)
  - Machine ID Instabox
  - Token Bot / API Key Google Gemini (`AIza...`) / token bot Telegram / token webhook
  - Password Basis Data PostgreSQL (`botwa`)
  - Kunci Vault (`vault.key`) dan Kunci SSH Pribadi (`id_ed25519`, `rotasi_insta_*`)
  - Sesi WhatsApp (`auth_info_baileys/creds.json`)
- **`app_config.json` bebas rahasia**: file ini hanya berisi konfigurasi non-sensitif (profil, `run.command`, `state.files`, `healthUrl`, dll.) dan disinkronkan supervisor ke node dalam bentuk ternormalisasi. Semua secret proyek disimpan di `.env` (mode 600) atau file state yang masuk snapshot vault terenkripsi.
- Template dan contoh (`templates/`, `examples/`) hanya memuat placeholder kosong (`TELEGRAM_BOT_TOKEN=`, dsb.).

---

## 2. Mekanisme Keamanan Teknis

1. **Izin Berkas Ketat (`chmod 600 / 700`)**:
   - Skrip installer mengatur izin file konfigurasi, `.env`, `node_config.json`, `app_config.json`, kunci SSH, dan direktori runtime menjadi `600` (hanya pemilik: `root` atau `user`), direktori home/state `700`, serta `/data/tmp` bertipe sticky `1777` dengan pemilik `root`.
   - `node_config.json` ditulis supervisor via SSH dengan `umask 077` dan `chmod 600`; berisi token node, URL tunnel, lease, dan kunci snapshot, tetapi tidak pernah berisi API key Instabox atau `vault.key`.
2. **Isolasi Vault Enkripsi**:
   - Arsip snapshot state dienkripsi menggunakan **AES-256-GCM** dengan *Authentication Tag*. Kunci enkripsi (`vault.key`) disimpan terpisah di `vps-bot` dan tidak pernah dibagikan ke node pekerja.
   - Transfer snapshot via tunnel juga dienkripsi dan diverifikasi SHA-256 serta ukurannya sebelum ekstraksi.
   - `seed-vault.sh` menghapus arsip tar sementara setelah masuk vault; output tar eksplisit memakai `umask 077`/mode `600`.
3. **Snapshot Allow-List & Validasi Path**:
   - `state_snapshot.mjs` hanya memasukkan/mengekstrak path yang diizinkan profil (`state.files`, `authDir`, `extraDirs`, dokumen/runtime relevan).
   - Path absolut, `..`, symlink/hardlink, tipe arsip tidak didukung, dan entri asing ditolak saat pack maupun extract.
   - `state.authDir` dibatasi nama direktori relatif sederhana; `state.extraDirs` dan `runtime.sourceDir` divalidasi/dinormalisasi; tidak boleh ada tabrakan path.
4. **Self-Fencing Token & Lease**:
   - Komunikasi node ↔ supervisor divalidasi token acak berentropi tinggi (`nodeToken`, `agent_token`, `internal_token`) serta lease dengan `leaseId` dan `epoch`.
   - `lease_guard.mjs` / `app_runner.mjs` menghentikan aplikasi (process group) dan keluar saat lease dicabut/digantikan atau heartbeat hilang melebihi grace period — mencegah dua instance aktif (mis. multi-login WhatsApp) dan eksekusi ganda.
   - Heartbeat generik memuat `appConnected`/`appConnectedAt`/`appProfile` dengan alias lama `waConnected`/`waConnectedAt` untuk kompatibilitas.
5. **Keamanan Source Proyek (`generic`)**:
   - `install-node.sh --app-src DIR` mengecualikan `.env`, `.git`, `node_modules`, `auth_info_baileys`, `staging`, `sv_runtime`, `.ssh`, `.sv`, cache, log, database (`*.db`, `*.sqlite*`), serta `app_config.json`/`node_config.json`.
   - `runtime.mode=auto` saat sinkronisasi juga mengecualikan direktori/berkas sensitif dan berat (`.env`, auth, staging, git, dependency, media, log, db, kunci) dengan batas ukuran/jumlah file.
   - `--app-config` hanya menyalin setelah validasi objek JSON; pengguna tetap wajib memastikan file bebas secret.
6. **Isolasi Kredensial & Cache**:
   - `sv_users.js` membaca auth dan cache pengguna dari `SV_AUTH_DIR` / `SV_DATA_DIR` (atau opsi eksplisit `authDir`/`cachePath`); `sv_realtime.js` menulis cache ke `<DATA_DIR>/dashboard_users.json`. Jangan menaruh salinan creds/auth di lokasi yang dapat diakses publik atau di luar direktori berizin `600/700`.
   - Kredensial basis data hanya ada di `.env` node (`DATABASE_URL` port tunnel `15432`) dan `.env` vps-bot (port lokal `5432`), bukan di kode/dokumen.
7. **Pembersihan Otomatis**:
   - Berkas log besar, arsip tarball sementara (staging/snapshot), dan dokumen non-kanonik dibersihkan otomatis oleh supervisor dan manajemen snapshot; dokumen `.md` hanya kanonik di `vps-bot`.

---

## 3. Checklist Sebelum Commit / Publikasi

- Pastikan tidak ada `app_config.json` berisi token/password, `.env` asli, `creds.json`, `node_config.json`, `vault.key`, `instabox_keys.json`, `machine_ids.json`, atau private key SSH di repo.
- Jalankan `git status --short` dan tinjau diff sebelum commit; contoh (`examples/`) hanya boleh berisi kode + placeholder.
- Laporkan masalah keamanan secara privat ke maintainer repositori, bukan di issue publik dengan data sensitif.
