// ===== lease_guard.js — Shim kompatibilitas ESM untuk bot WhatsApp =====
// Implementasi utama ada di lease_guard.mjs (dipakai juga oleh app_runner.mjs
// untuk proyek universal). File ini mempertahankan import lama `./lease_guard.js`.
export * from './lease_guard.mjs';
export { default } from './lease_guard.mjs';
