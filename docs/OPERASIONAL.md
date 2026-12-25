# Panduan Operasional & Troubleshooting

Panduan ini berisi langkah-langkah pemeliharaan rutin, pemantauan, dan pemecahan masalah (troubleshooting) untuk sistem `etgn/rotasi_vps`.

---

## 1. Memeriksa Status Layanan

### Di VPS Kontrol (`vps-bot` - Alpine / OpenRC):
```bash
# Cek status seluruh layanan supervisor & realtime
rc-service sv-supervisor status
rc-service sv-realtime status
rc-service sv-tunnel status
rc-service sv-agent status
rc-service postgresql status

# Melihat log langsung
tail -f /var/log/sv-supervisor.log
tail -f /var/log/sv-tunnel.log
```

### Di Node Pekerja Instabox (`vps-insta` s.d. `4` - Debian / systemd):
```bash
# Cek status agent dan bot WhatsApp
sudo systemctl status sv-agent
sudo systemctl status bot-wa
sudo systemctl status opencode-web

# Melihat log bot WhatsApp
sudo journalctl -u bot-wa -f
```

---

## 2. Perintah Manajemen Manual

- **Memicu Rotasi Manual ke Node Tertentu**:
  ```bash
  node /root/bot_wa/cold_supervisor.js rotate vps-insta-2
  ```
- **Memeriksa Status Vault**:
  ```bash
  node /root/bot_wa/sv_vault_cli.js verify
  ```
- **Melihat Daftar Mesin Instabox & Machine ID**:
  ```bash
  node /root/bot_wa/scripts/instabox-machines.mjs
  ```
- **Memperbarui User SSH Instabox di `vps-bot`**:
  ```bash
  sudo bash /root/bot_wa/scripts/set-ssh-users.sh ibssh_u1 ibssh_u2 ibssh_u3 ibssh_u4
  ```

---

## 3. Troubleshooting Umum

1. **Node Gagal Start / Cooldown Terus**:
   - Penyebab: Instabox mencapai batas kuota Free Plan harian.
   - Solusi: Supervisor secara otomatis akan merotasi ke node cadangan lain yang sehat. Pastikan minimal 2 dari 4 VM Instabox Anda aktif atau kuotanya mencukupi.
2. **Koneksi PostgreSQL Ditolak**:
   - Penyebab: Tunnel SSH port 15432 belum tersambung atau *password* basis data di `.env` tidak sinkron.
   - Solusi: Periksa log `pg_tunnel.js` atau jalankan ulang `install-vps-bot.sh` untuk menyelaraskan ulang *role* dan *password* basis data.
3. **WhatsApp Terputus / Sesi Invalid**:
   - Penyebab: Sesi Baileys kedaluwarsa atau terjadi multi-login.
   - Solusi: Lakukan *pairing* ulang menggunakan `pair-whatsapp.mjs`, lalu seed ulang vault dengan `seed-vault.sh`.
