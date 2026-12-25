# Arsitektur Sistem Rotasi VPS & Supervisor Instabox

Dokumen ini menjelaskan secara mendalam komponen teknis dan alur kerja sistem **`etgn/rotasi_vps`**.

---

## 1. Komponen Utama

### A. Control Plane (`vps-bot`)
- **Supervisor (`cold_supervisor.js`)**: Otak sistem yang berjalan di latar belakang OpenRC. Memantau kesehatan node aktif, mengelola masa aktif shift (default 5,5 jam), memicu snapshot berkala, mendeteksi kegagalan/cooldown, serta mengeksekusi rotasi dan failover secara otomatis.
- **PostgreSQL 18 (`vps-bot:5432`)**: Basis data relasional terpusat tempat menyimpan seluruh data pengguna, grup, ingatan AI, dan riwayat bot. Akses TCP dibatasi ketat via `pg_hba.conf` hanya untuk loopback dan koneksi tunnel dari node aktif.
- **Vault Terenkripsi (`sv_vault.js`)**: Menyimpan riwayat revisi arsip tarball state (mengandung `auth_info_baileys/creds.json`, `.env`, dll.) dengan enkripsi `aes-256-gcm`.
- **Realtime & Dashboard (`sv_realtime.js`, `sv_tunnel.js`)**: Menyediakan server WebSocket metrik dan Cloudflare Quick Tunnel agar owner dapat memantau sistem dari luar serta mengirim kartu interaktif `.sv`.

### B. Worker Pool (`vps-insta` s.d. `vps-insta-4`)
- **Bot WhatsApp (`index.js`)**: Berjalan di node aktif menggunakan kerangka kerja Baileys.
- **Lease Guard (`lease_guard.js`)**: Klien lokal yang rutin mengirim heartbeat ke peladen kontrol. Jika lease kedaluwarsa atau supervisor berpindah, bot akan langsung menutup koneksi WhatsApp (*self-fence*).
- **Python Worker (`worker/`)**: Menjalankan alat pemrosesan media (`yt-dlp`, `sodl.py`, `autoclip.py`, `stylemimic.py`) di dalam virtual environment Python terisolasi (`/data/home/venv`).
- **OpenCode V2**: Peladen pengembangan lokal (`opencode serve` di port `127.0.0.1:4096`) untuk integrasi asisten AI berstandar tinggi.

---

## 2. Alur Siklus Hidup & Rotasi (Lifecycle & Rotation Flow)

1. **Bootstrap & Recovery**:
   - Saat pertama kali dinyalakan atau setelah kegagalan fatal, supervisor mencari node siap di pool, menyalakan mesin via REST API Instabox, menyinkronkan berkas runtime, memulihkan snapshot terbaru dari vault, menulis konfigurasi node, lalu memberikan *lease*.
2. **Operasi Normal & Heartbeat**:
   - Node aktif menjalankan bot WhatsApp dan mengirim heartbeat tiap 5 detik. Supervisor melakukan probe SSH dan memeriksa status koneksi WhatsApp.
3. **Rotasi Berkala (Shift 5,5 Jam)**:
   - Ketika durasi shift mencapai batas (5,5 jam), supervisor menyiapkan node cadangan berikutnya, memastikan berkas runtime identik, mengambil snapshot baseline, melakukan *cutover* (menghentikan node lama dengan aman, mengambil snapshot final DB/WAL, memulihkan ke node baru, dan menyalakan bot di node baru).
4. **Failover Otomatis**:
   - Jika node aktif mengalami *cooldown* (Free Plan limit) atau kehilangan heartbeat selama >5 menit, supervisor langsung mencabut lease, memagari node lama, mengambil snapshot darurat (atau fallback ke snapshot vault terakhir), dan memulihkan operasional di node cadangan sehat berikutnya.
