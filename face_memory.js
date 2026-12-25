// ===== face_memory.js — Memori wajah permanen (PostgreSQL) =====
// Menyimpan referensi wajah (foto + nama + nomor WA) secara append-only.
// Tidak ada fungsi hapus/ubah di modul ini; tabel face_memories juga dilindungi
// trigger PostgreSQL yang menolak UPDATE, DELETE, dan TRUNCATE.
import sharp from 'sharp';

export const FACE_IMAGE_MAX_SIDE = 512;
export const FACE_IMAGE_MIME = 'image/jpeg';
export const FACE_OWNER_NUMBER = '6283853162123';
export const FACE_OWNER_NAME = 'Fiqi';

export const FACE_DESCRIBE_PROMPT = `Analisis gambar ini untuk pendaftaran wajah.
- Jika tidak ada wajah manusia yang jelas/terlihat, balas HANYA: TIDAK_ADA_WAJAH
- Jika ada lebih dari satu wajah manusia yang dominan/berbeda, balas HANYA: BANYAK_WAJAH
- Jika tepat satu wajah manusia yang jelas, deskripsikan ciri fisik wajah orang tersebut secara detail dan netral dalam bahasa Indonesia (bentuk wajah, warna & gaya rambut, alis, mata, hidung, mulut/bibir, warna kulit, ciri khas seperti tahi lalat/jerawat/jenggot/kacamata). Jangan menebak identitas/nama/pekerjaan. Jangan menyebut pakaian/latar belakang kecuali aksesori wajah permanen seperti kacamata.`;

export const FACE_COMPARE_PROMPT = `Apakah orang pada gambar pertama dan gambar kedua adalah orang yang sama? Cocokkan ciri wajah (bentuk wajah, mata, hidung, mulut, rambut, kulit); abaikan pakaian, latar belakang, pose, dan pencahayaan. Jika salah satu gambar tidak memiliki wajah manusia yang jelas, jawab TIDAK. Jawab HANYA satu kata: YA atau TIDAK.`;

export function normalizePhoneDigits(input) {
    let digits = String(input || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    else if (digits.startsWith('8')) digits = '62' + digits;
    if (digits === '32878108913709') return FACE_OWNER_NUMBER;
    return digits;
}

export function formatWaNumberForDisplay(number) {
    const digits = String(number || '').replace(/[^0-9]/g, '');
    if (!digits) return '';
    if (digits.startsWith('62') && digits.length >= 11) {
        const rest = digits.slice(2);
        const p1 = rest.slice(0, 3);
        const p2 = rest.slice(3, 7);
        const p3 = rest.slice(7);
        return `+62 ${p1}-${p2}${p3 ? `-${p3}` : ''}`;
    }
    return `+${digits}`;
}

const SELF_EXACT_RE = /^(?:(?:ini|itu|foto\s+ini|gambar\s+ini)\s+)?(?:(?:adalah|ialah|merupakan)\s+)?(?:(?:wajah(?:ku)?|muka(?:ku)?|foto(?:ku)?)\s*)?(?:aku|saya|gue|gua|gw)(?:\s+(?:sendiri|doang|aja|saja))?$/i;
const SELF_SENDIRI_PREFIX_RE = /^(?:(?:ini|itu)\s+)?(?:(?:adalah|ialah|merupakan)\s+)?(?:(?:wajah(?:ku)?|muka(?:ku)?|foto(?:ku)?)\s+)?(?:aku|saya|gue|gua|gw)\s+sendiri\b/i;

const FACE_REG_MARKERS = [
    /^(?:ini|itu)\s+(?:adalah|ialah|merupakan)\s+/i,
    /^(?:ini|itu)\s+(?:wajah(?:nya)?|namanya)\s*[:=]?\s*/i,
    /^(?:kenalkan|perkenalkan)\s+(?:ini\s+|dia\s+|orang\s+ini\s+)?/i,
    /^(?:simpan|ingat|catat|daftarkan|rekam)\s+(?:wajah|muka|foto)\s+(?:ini\s+)?/i,
    /^nama\s+(?:dia|orang\s+ini|nya)\s*[:=]?\s*/i,
    /^namanya\s*[:=]?\s*/i
];

const PHONE_CANDIDATE_RE = /\+?\(?\d[\d\s().-]{7,}\d/g;
const WA_HINT_RE = /\b(?:nomor|nomer|no\.?)\s*(?:wa|whatsapp|hp|telp|telepon)\b|\b(?:wa|whatsapp)\b\s*(?:nya)?\s*[:=]?\s*\+?\d/i;
const NUMBER_HINT_BEFORE_RE = /\b(?:nomor|nomer|no\.?|wa|whatsapp|hp|telp|telepon)\b/i;

function cleanForMatch(text) {
    return String(text || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

function isSelfRegistration(cleanText) {
    if (SELF_EXACT_RE.test(cleanText)) return true;
    if (SELF_SENDIRI_PREFIX_RE.test(cleanText)) return true;
    return false;
}

function cleanPersonName(raw) {
    let name = String(raw || '').replace(/\s+/g, ' ').trim();
    name = name.replace(/^[\[\]{}"'`]+|[\[\]{}"'`]+$/g, '');
    name = name.replace(/^[\s,;:!?.\-–—|]+|[\s,;:!?.\-–—|]+$/g, '').trim();
    if (!name || name.length > 60) return '';
    if (/\d/.test(name)) return '';
    if (!/\p{L}/u.test(name)) return '';
    if (!/^[\p{L}\p{M}][\p{L}\p{M}\p{N}' .\-]*$/u.test(name)) return '';
    const words = name.split(/\s+/).filter(Boolean);
    if (!words.length || words.length > 5) return '';
    return name;
}

function findPhoneCandidates(text) {
    const found = [];
    PHONE_CANDIDATE_RE.lastIndex = 0;
    let match;
    while ((match = PHONE_CANDIDATE_RE.exec(text)) !== null) {
        const raw = String(match[0] || '').trim();
        const digits = normalizePhoneDigits(raw);
        if (digits.length < 10 || digits.length > 18) continue;
        const before = text.slice(Math.max(0, match.index - 40), match.index);
        const hinted = NUMBER_HINT_BEFORE_RE.test(before);
        found.push({ raw, digits, index: match.index, end: match.index + match[0].length, hinted });
        if (match.index === PHONE_CANDIDATE_RE.lastIndex) PHONE_CANDIDATE_RE.lastIndex++;
    }
    return found;
}

function stripPhoneDescriptor(text) {
    return String(text || '')
        .replace(/[[\](){}"'`]/g, ' ')
        .replace(/\b(?:nomor|nomer|no\.?|wa|whatsapp|hp|telp|telepon|adalah|ialah|merupakan|ini|itu|nya)\b/gi, ' ')
        .replace(/[\s,;:.\-=–—+|]+/g, ' ')
        .trim();
}

function extractLegacyName(prefix) {
    let nameSource = String(prefix || '').trim();
    nameSource = nameSource.replace(/[\s,;|.!?()[\]\-–—+]+$/g, '').trim();
    nameSource = nameSource
        .replace(/[\s,;|.!?()[\]\-–—+]*(?:\b(?:dan|serta)\b\s*)?(?:\bini\s+)?(?:\b(?:adalah|ialah|merupakan)\s+)?(?:\b(?:nomor|nomer|no\.?)\s*)?(?:\b(?:wa|whatsapp|hp|telp|telepon)\b)?\s*(?:nya)?\s*[:=]?\s*$/i, '')
        .trim();
    nameSource = nameSource.replace(/^(?:nama\s*[:=]\s*)/i, '').trim();
    return cleanPersonName(nameSource);
}

// Parser caption pendaftaran wajah (murni teks, tanpa DB/network).
// Format utama: "ini adalah <nomor wa>" (nama diambil dari DB/nomor oleh handler).
// Format self: "aku sendiri" / "ini aku sendiri" / "ini adalah aku".
// Format lama tetap didukung: "ini adalah Budi dan ini adalah nomor wa +62...".
export function parseFaceRegistrationCaption(caption) {
    const text = String(caption || '').replace(/\s+/g, ' ').trim();
    if (!text) return { isRegistration: false };

    const clean = cleanForMatch(text);
    if (isSelfRegistration(clean)) {
        return {
            isRegistration: true,
            kind: 'self',
            isSelf: true,
            name: '',
            waNumber: null,
            waNumberRaw: '',
            needsNameLookup: true
        };
    }

    let markerIndex = -1;
    let markerLen = 0;
    for (let i = 0; i < FACE_REG_MARKERS.length; i++) {
        const match = text.match(FACE_REG_MARKERS[i]);
        if (match) {
            markerIndex = i;
            markerLen = match[0].length;
            break;
        }
    }
    if (markerIndex === -1) return { isRegistration: false };

    const rest = text.slice(markerLen).trim();
    const phones = findPhoneCandidates(rest);
    const phone = phones.find((p) => p.hinted) || phones[0];
    if (!phone) {
        if (WA_HINT_RE.test(rest) || /\d{7,}/.test(rest)) {
            return {
                isRegistration: true,
                error: 'Nomor WA pada caption tidak valid. Contoh: "ini adalah +62 838-5316-2123".'
            };
        }
        return { isRegistration: false };
    }

    const prefix = rest.slice(0, phone.index);
    const suffix = rest.slice(phone.index + phone.raw.length);
    const prefixRemainder = stripPhoneDescriptor(prefix);
    const suffixRemainder = stripPhoneDescriptor(suffix).replace(/[\s,;:.\-=–—+()[\]{}"'`]+/g, '').trim();
    if (!prefixRemainder && !suffixRemainder) {
        return {
            isRegistration: true,
            kind: 'number',
            name: '',
            waNumber: phone.digits,
            waNumberRaw: phone.raw,
            needsNameLookup: true
        };
    }

    const legacyName = extractLegacyName(prefix);
    if (!legacyName) {
        return {
            isRegistration: true,
            error: 'Format caption tidak valid. Gunakan "ini adalah +62 838-5316-2123" atau "aku sendiri".'
        };
    }
    return {
        isRegistration: true,
        kind: 'legacy',
        name: legacyName,
        waNumber: phone.digits,
        waNumberRaw: phone.raw,
        needsNameLookup: true
    };
}

export function cleanFacePersonName(value) {
    const name = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!name) return '';
    if (!/\p{L}/u.test(name)) return '';
    if (/^\+?[\d\s().-]+$/.test(name)) return '';
    return name;
}

export function pickFacePersonName(candidates, waNumber = '') {
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
        const name = cleanFacePersonName(candidate);
        if (name) return name;
    }
    const digits = normalizePhoneDigits(waNumber);
    return formatWaNumberForDisplay(digits) || String(waNumber || '').trim();
}

export function parseFaceDescriptionResult(raw) {
    const text = String(raw || '').trim();
    const upper = text.toUpperCase();
    if (/^TIDAK_ADA_WAJAH\b/.test(upper) || /\bTIDAK_ADA_WAJAH\b/.test(upper.slice(0, 80))) {
        return { ok: false, reason: 'no_face' };
    }
    if (/^BANYAK_WAJAH\b/.test(upper) || /\bBANYAK_WAJAH\b/.test(upper.slice(0, 80))) {
        return { ok: false, reason: 'multiple_faces' };
    }
    const description = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    if (description.length < 20) return { ok: false, reason: 'invalid_description' };
    return { ok: true, description };
}

export function parseFaceCompareAnswer(raw) {
    const text = String(raw || '').trim().toUpperCase();
    if (!text) return false;
    if (/\bTIDAK\b/.test(text)) return false;
    return /\bYA\b/.test(text);
}

export async function normalizeFaceImage(buffer) {
    if (!buffer || !buffer.length) throw new Error('Gambar kosong.');
    return await sharp(buffer, { failOn: 'none' })
        .rotate()
        .resize({
            width: FACE_IMAGE_MAX_SIDE,
            height: FACE_IMAGE_MAX_SIDE,
            fit: 'inside',
            withoutEnlargement: true
        })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 80 })
        .toBuffer();
}

function toIsoString(value) {
    if (!value) return '';
    try {
        const d = value instanceof Date ? value : new Date(value);
        return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
    } catch {
        return String(value || '');
    }
}

// Store append-only untuk tabel face_memories. Sengaja tidak menyediakan
// update/delete; trigger PostgreSQL menolak perubahan/penghapusan baris.
export function createFaceMemoryStore(db, options = {}) {
    const cacheTtlMs = Math.max(1000, Number(options.cacheTtlMs) || 120000);
    let cache = null;

    function clearCache() {
        cache = null;
    }

    function rowToFace(row) {
        const rawPhoto = row.photo_data;
        const photoData = Buffer.isBuffer(rawPhoto) ? rawPhoto : Buffer.from(rawPhoto || []);
        return {
            id: Number(row.id),
            name: String(row.name || ''),
            waNumber: row.wa_number ? String(row.wa_number) : '',
            ownerSelf: Number(row.owner_self) === 1,
            faceDesc: String(row.face_desc || ''),
            photoMime: String(row.photo_mime || FACE_IMAGE_MIME),
            photoData,
            registeredBy: String(row.registered_by || ''),
            sourceChatId: String(row.source_chat_id || ''),
            createdAt: toIsoString(row.created_at)
        };
    }

    async function listFaces() {
        const now = Date.now();
        if (cache && now - cache.at < cacheTtlMs) {
            return cache.rows.map((face) => ({ ...face }));
        }
        const rows = await db.prepare(`
            SELECT id, name, wa_number, owner_self, face_desc,
                   photo_mime, photo_data, registered_by, source_chat_id, created_at
            FROM face_memories
            ORDER BY id ASC
        `).all();
        const mapped = rows.map(rowToFace);
        cache = { at: now, rows: mapped };
        return mapped.map((face) => ({ ...face }));
    }

    async function addFace(entry) {
        const name = String(entry?.name || '').trim();
        if (!name) throw new Error('Nama wajah wajib diisi.');
        const waNumber = entry?.waNumber ? normalizePhoneDigits(entry.waNumber) : null;
        const ownerSelf = entry?.ownerSelf ? 1 : 0;
        const faceDesc = String(entry?.faceDesc || '').trim().slice(0, 4000) || null;
        const photoData = Buffer.isBuffer(entry?.photoData) ? entry.photoData : Buffer.from(entry?.photoData || []);
        if (!photoData.length) throw new Error('Foto wajah wajib diisi.');
        const photoMime = String(entry?.photoMime || FACE_IMAGE_MIME).trim() || FACE_IMAGE_MIME;
        const info = await db.prepare(`
            INSERT INTO face_memories
                (name, wa_number, owner_self, face_desc, photo_mime, photo_data, registered_by, source_chat_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            RETURNING id
        `).run(
            name,
            waNumber,
            ownerSelf,
            faceDesc,
            photoMime,
            photoData,
            String(entry?.registeredBy || ''),
            String(entry?.sourceChatId || '')
        );
        clearCache();
        return {
            id: Number(info.lastInsertRowid),
            name,
            waNumber: waNumber || '',
            ownerSelf: !!ownerSelf
        };
    }

    async function getCount() {
        const row = await db.prepare('SELECT COUNT(*) AS c FROM face_memories').get();
        return Number(row?.c) || 0;
    }

    return {
        listFaces,
        addFace,
        getCount,
        clearCache
    };
}
