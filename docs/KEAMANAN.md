# Kebijakan Keamanan (Security Policy)

Keamanan sistem **`etgn/rotasi_vps`** dirancang dengan prinsip *Defense-in-Depth* dan *Zero-Trust Secrets Management*.

---

## 1. Aturan Ketat Pengelolaan Rahasia (Secrets)

- **JANGAN PERNAH** menuliskan nilai asli berikut ke dalam repositori, dokumen publik, commit git, maupun chat:
  - API Key Instabox (`ibk_...`)
  - Machine ID Instabox
  - Token Bot / API Key Google Gemini (`AIza...`)
  - Password Basis Data PostgreSQL (`botwa`)
  - Kunci Vault (`vault.key`) dan Kunci SSH Pribadi (`id_ed25519`, `rotasi_insta_*`)
  - Sesi WhatsApp (`auth_info_baileys/creds.json`)

---

## 2. Mekanisme Keamanan Teknis

1. **Izin Berkas Ketat (`chmod 600 / 700`)**:
   - Semua skrip installer otomatis mengatur izin berkas konfigurasi, `.env`, kunci SSH, dan direktori runtime menjadi `600` (hanya bisa dibaca oleh pemilik, yaitu `root` atau `user`).
2. **Isolasi Vault Enkripsi**:
   - Arsip snapshot state dienkripsi menggunakan standar industri **AES-256-GCM** dengan *Authentication Tag*. Kunci enkripsi disimpan terpisah di `vps-bot` dan tidak pernah dibagikan ke node pekerja.
3. **Self-Fencing Token & Lease**:
   - Komunikasi antara node pekerja dan supervisor divalidasi menggunakan token acak berentropi tinggi (`internal_token`, `agent_token`, `nodeToken`) serta masa berlaku lease yang ketat. Bot akan berhenti otomatis jika lease dicabut.
4. **Pembersihan Otomatis**:
   - Berkas log berukuran besar, arsip tarball sementara, dan data non-kanonik dibersihkan secara otomatis oleh skrip supervisor dan manajemen snapshot.
