// ===== Pure helpers + registry metadata untuk tools bot WhatsApp =====
// Modul ini tidak menyentuh jaringan/DB agar mudah diuji dan dipakai bersama oleh
// handler manual (command) dan AI function calling.

export const BOT_NAME = 'Kopa';

// Deteksi panggilan nama bot (mis. "kopa", "eh Kopa!", "kopaa") sebagai kata utuh,
// case-insensitive, tanpa menangkap kata lain yang hanya mirip (mis. "kopi", "kopaja").
export function isBotNameCalled(text, botName = BOT_NAME) {
    const raw = String(text || '');
    const name = String(botName || '').trim();
    if (!raw || !name) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const body = /[a-z]$/i.test(escaped) ? `${escaped}+` : escaped;
    const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])${body}(?=$|[^\\p{L}\\p{N}])`, 'iu');
    return pattern.test(raw);
}

export const STORY_MAX_SECONDS_DEFAULT = 90;

export function formatStoryDuration(sec) {
    const total = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function parseStoryTimeToken(token) {
    const t = String(token || '').trim().replace(',', '.');
    if (!t) return NaN;
    if (t.includes(':')) {
        const parts = t.split(':').map(Number);
        if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        return NaN;
    }
    if (t.includes('.')) {
        const [m, s] = t.split('.');
        if (!/^\d+$/.test(m) || !/^\d{1,2}$/.test(s)) return NaN;
        const sec = Number(s);
        if (sec >= 60) return NaN;
        return Number(m) * 60 + sec;
    }
    if (/^\d+$/.test(t)) return Number(t);
    return NaN;
}

export function parseStoryTrimRange(text, durationSec, maxSeconds = STORY_MAX_SECONDS_DEFAULT) {
    const m = String(text || '').trim().match(/^([0-9]+(?:[.:][0-9]{1,2})?)\s*[-–—]\s*([0-9]+(?:[.:][0-9]{1,2})?)$/);
    if (!m) return { ok: false, error: 'Format rentang tidak valid. Contoh: 1.20 - 2.50' };
    const start = parseStoryTimeToken(m[1]);
    const end = parseStoryTimeToken(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
        return { ok: false, error: 'Format waktu tidak valid. Gunakan menit.detik (contoh 1.20 - 2.50) atau menit:detik.' };
    }
    if (start < 0 || end <= start) return { ok: false, error: 'Waktu mulai harus lebih kecil dari waktu selesai.' };
    if (Number.isFinite(durationSec) && durationSec > 0 && end > durationSec + 0.75) {
        return { ok: false, error: `Waktu selesai melebihi durasi video (${formatStoryDuration(durationSec)}).` };
    }
    const span = end - start;
    if (span > maxSeconds + 0.05) {
        return { ok: false, error: `Rentang ${m[1]} - ${m[2]} = ${Math.round(span)} detik, melebihi batas ${maxSeconds} detik.\nPerkecil potongannya, contoh: 1.20 - 2.50.` };
    }
    if (span < 0.5) return { ok: false, error: 'Rentang terlalu pendek (minimal 0,5 detik).' };
    return { ok: true, start, end, duration: span };
}

export function parseFpsValue(val) {
    const s = String(val || '').trim();
    if (!s) return 0;
    if (s.includes('/')) {
        const [a, b] = s.split('/').map(Number);
        return Number(b) ? a / b : 0;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
}

// Hitung bitrate video agar hasil aman di bawah target (default 50 MB) dengan
// hard cap 55 MB. Mengembalikan kbps video (integer, minimal 120).
export function chooseStoryVideoKbps({
    durationSec,
    sourceBitrateKbps = 0,
    targetBytes = 50 * 1024 * 1024,
    maxVideoKbps = 20000,
    audioKbps = 96
}) {
    const dur = Math.max(0.5, Number(durationSec) || 0.5);
    const totalKbps = Math.floor((Number(targetBytes) * 8 * 0.92) / dur / 1000);
    const usable = Math.max(120, totalKbps - audioKbps);
    const cap = maxVideoKbps > 0 ? maxVideoKbps : usable;
    const src = Number(sourceBitrateKbps) || 0;
    const sourceCap = src > audioKbps ? (src - audioKbps) : cap;
    return Math.max(120, Math.min(usable, cap, sourceCap));
}

// Normalisasi pilihan tampilan menu teks/kartu.
export function parseUiModeChoice(text) {
    const t = String(text || '').trim().toLowerCase();
    if (!t) return null;
    if (['1', 'teks', 'text', 'tulisan', 'menu teks', 'tanpa kartu'].includes(t)) return 'text';
    if (['2', 'kartu', 'card', 'tombol', 'menu kartu', 'interaktif'].includes(t)) return 'card';
    return null;
}

export function decodeDuckDuckGoHref(href) {
    let h = String(href || '').trim();
    if (!h) return '';
    if (h.startsWith('//')) h = `https:${h}`;
    try {
        const u = new URL(h);
        const uddg = u.searchParams.get('uddg');
        if (uddg) return decodeURIComponent(uddg);
        return u.toString();
    } catch {
        return h;
    }
}

function decodeHtmlEntities(s) {
    return String(s || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 32))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16) || 32));
}

function stripHtmlTags(s) {
    return decodeHtmlEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function parseDuckDuckGoLite(html, limit = 5) {
    const results = [];
    const src = String(html || '');
    const re = /<a[^>]*href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>[\s\S]*?<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
    let m;
    while ((m = re.exec(src)) && results.length < limit) {
        const url = decodeDuckDuckGoHref(m[1]);
        const title = stripHtmlTags(m[2]);
        const snippet = stripHtmlTags(m[3]);
        if (title && url) results.push({ title, snippet, url });
    }
    if (results.length === 0) {
        // Fallback parser: ambil anchor result-link lalu snippet berikutnya secara terpisah.
        const anchors = [...src.matchAll(/<a[^>]*href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/gi)];
        for (const a of anchors.slice(0, limit)) {
            const idx = a.index ?? 0;
            const tail = src.slice(idx, idx + 2500);
            const sn = tail.match(/<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/i);
            const url = decodeDuckDuckGoHref(a[1]);
            const title = stripHtmlTags(a[2]);
            if (title && url) results.push({ title, snippet: sn ? stripHtmlTags(sn[1]) : '', url });
        }
    }
    return results;
}

export function buildWebSearchPrompt(query, results) {
    const lines = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.snippet || '(tanpa cuplikan)'}\n   Sumber: ${r.url}`).join('\n');
    return `Jawab pertanyaan pengguna menggunakan hasil pencarian web terkini di bawah ini. Jawab ringkas, akurat, dalam bahasa pengguna, dan sebutkan sumbernya (nomor) bila relevan. Jika hasil tidak cukup untuk menjawab, katakan dengan jujur dan berikan informasi yang ada.\n\nPertanyaan: ${query}\n\nHasil pencarian:\n${lines}`;
}

export function buildMapsSearchUrl(query, { locationText = '', savedLocation = null } = {}) {
    const q = String(query || '').trim();
    const loc = String(locationText || '').trim();
    let searchText = q;
    if (loc && !q.toLowerCase().includes(loc.toLowerCase())) searchText = `${q} di ${loc}`;
    else if (!loc && savedLocation && savedLocation.label && !q.toLowerCase().includes(String(savedLocation.label).toLowerCase())) {
        searchText = `${q} dekat ${savedLocation.label}`;
    }
    if (!searchText) return null;
    const lat = Number(savedLocation?.lat);
    const lng = Number(savedLocation?.lng);
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0);
    const ifLocGiven = !!loc;
    if (!ifLocGiven && hasCoords) {
        return `https://www.google.com/maps/search/${encodeURIComponent(searchText)}/@${lat},${lng},15z`;
    }
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(searchText)}`;
}

export function normalizeParticipantList(meta) {
    const participants = Array.isArray(meta?.participants) ? meta.participants : [];
    const out = [];
    const seen = new Set();
    for (const p of participants) {
        const rawIds = [p.id, p.jid, p.lid, p.phoneNumber, p.pn].filter(Boolean).map(String);
        const ids = [];
        const nums = [];
        for (const raw of rawIds) {
            const s = typeof raw === 'string' ? raw.trim() : '';
            if (!s || !/^[0-9]+(?::[0-9]+)?(?:@(?:s\.whatsapp\.net|lid))?$/.test(s)) continue;
            let jid;
            if (s.includes('@')) {
                const local = s.split('@')[0].split(':')[0];
                const server = s.split('@')[1];
                jid = `${local}@${server}`;
            } else {
                jid = `${s}@s.whatsapp.net`;
            }
            if (!jid || jid === '@') continue;
            if (!ids.includes(jid)) ids.push(jid);
            const num = normalizeDigits(jid);
            if (num && !nums.includes(num)) nums.push(num);
        }
        if (ids.length === 0) continue;
        const primary = ids[0];
        if (seen.has(primary)) continue;
        seen.add(primary);
        const name = String(p.name || p.notify || p.vname || p.verifiedName || p.pushName || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        out.push({
            id: primary,
            jids: ids,
            nums,
            name: name || nums[0] || primary,
        });
    }
    return out;
}

export function normalizeDigits(input) {
    const clean = String(input || '').split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    if (clean === '32878108913709') return '6283853162123';
    return clean;
}

export function findParticipantByRef(ref, participants) {
    const raw = String(ref || '').trim().replace(/^@+/, '');
    if (!raw) return null;
    const list = Array.isArray(participants) ? participants : [];
    const lower = raw.toLowerCase();
    for (const p of list) {
        if (p.id.toLowerCase() === lower || p.jids.some((j) => j.toLowerCase() === lower)) return p;
    }
    const digits = normalizeDigits(raw);
    if (digits) {
        for (const p of list) {
            if (p.nums.includes(digits) || normalizeDigits(p.id) === digits) return p;
        }
    }
    for (const p of list) {
        if (p.name && p.name.toLowerCase() === lower) return p;
    }
    return null;
}

// Pilih target mention yang manusiawi: utamakan JID PN (@s.whatsapp.net) agar
// WhatsApp menampilkan nama kontak, bukan deretan angka LID mentah.
function pickMentionTarget(p) {
    const jids = Array.isArray(p?.jids) ? p.jids : [];
    const pnJid = jids.find((j) => String(j).toLowerCase().endsWith('@s.whatsapp.net'));
    if (pnJid) {
        const num = String(pnJid).split('@')[0].split(':')[0];
        if (num) return { jid: pnJid, text: `@${num}` };
    }
    if (normalizeDigits(p?.id) === '6283853162123') {
        return { jid: '6283853162123@s.whatsapp.net', text: '@6283853162123' };
    }
    const name = String(p?.name || '').trim();
    if (name && !/^[0-9]+$/.test(name)) return { jid: p.id, text: `@${name}` };
    return null;
}

// Parse direktif [[tag:JID]] dan [[reply:JID]] dari balasan AI. Hanya peserta
// yang benar-benar ada di grup yang boleh di-mention/quote.
// [[reply:JID]] hanya memicu quote (tidak menulis @ID mentah ke teks).
export function parseAiDirectives(text, participants) {
    const src = String(text || '');
    const mentions = new Set();
    const replyRefs = [];
    const tags = [];
    let out = src.replace(/\[\[\s*(tag|reply)\s*:\s*([^\]]+?)\s*\]\]/gi, (full, kind, ref) => {
        const p = findParticipantByRef(ref, participants);
        if (!p) return '';
        if (String(kind || '').toLowerCase() === 'reply') {
            replyRefs.push(p);
            return '';
        }
        const target = pickMentionTarget(p);
        if (!target) return '';
        tags.push({ jid: target.jid, name: p.name });
        mentions.add(target.jid);
        return target.text;
    });
    out = out.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: out, mentions: [...mentions], tags, replyParticipants: replyRefs };
}

export function stripAiDirectivesForDm(text, participants) {
    return String(text || '').replace(/\[\[\s*(tag|reply)\s*:\s*([^\]]+?)\s*\]\]/gi, (full, kind, ref) => {
        const p = findParticipantByRef(ref, participants);
        if (!p) return '';
        if (String(kind || '').toLowerCase() === 'reply') return '';
        const name = String(p.name || '').trim();
        if (name && !/^[0-9]+$/.test(name)) return `@${name}`;
        return '';
    }).replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').trim();
}

// ===== Registry metadata tools =====
// `manualCommands` = command manual yang memakai tool ini. `ai` = diekspos ke AI.
// `params` = argumen function calling (type sederhana) + wajib/tidak.
// `mediaKinds` = jenis media yang bisa dipakai bila tool butuh lampiran.
// `manualGroupOutput` = manual command tetap dijawab di grup (khusus stiker).
// `manualGroupGating` = manual command di grup wajib `.addgruptools`.
// `groupSafe` = tool info/pencarian AI yang boleh dijawab langsung di grup
//   (tidak dianggap "tools" untuk gating/peringatan/routing DM).
export const TOOL_REGISTRY = {
    web_search: {
        name: 'web_search',
        label: 'Cari di Web',
        description: 'Cari info terkini di web + sumber.',
        manualCommands: [],
        ai: true,
        groupSafe: true,
        params: {
            query: { type: 'string', required: true, description: 'Topik/pertanyaan.' }
        }
    },
    maps_search: {
        name: 'maps_search',
        label: 'Cari di Google Maps',
        description: 'Tautan Google Maps untuk tempat/alamat/kategori; pakai lokasi tersimpan bila ada.',
        manualCommands: [],
        ai: true,
        groupSafe: true,
        params: {
            query: { type: 'string', required: true, description: 'Tempat/alamat/kategori.' },
            location: { type: 'string', required: false, description: 'Kota/daerah; kosong = lokasi tersimpan.' }
        }
    },
    youtube_search: {
        name: 'youtube_search',
        label: 'Cari YouTube',
        description: 'Cari video YouTube (judul, durasi, channel, link).',
        manualCommands: [],
        ai: true,
        groupSafe: true,
        params: {
            query: { type: 'string', required: true, description: 'Kata kunci video.' }
        }
    },
    social_search: {
        name: 'social_search',
        label: 'Cari di TikTok/IG/Threads/FB/YouTube',
        description: 'Cari video atau konten di TikTok, Instagram, Threads, Facebook, YouTube, atau web.',
        manualCommands: [],
        ai: true,
        groupSafe: true,
        params: {
            query: { type: 'string', required: true, description: 'Kata kunci pencarian.' },
            platform: { type: 'string', required: false, enum: ['all', 'tiktok', 'instagram', 'threads', 'facebook', 'youtube'], description: 'Platform target (tiktok, instagram, threads, facebook, youtube, all).' }
        }
    },
    download: {
        name: 'download',
        label: 'Download Media Sosial',
        description: 'Download video/audio/dokumen dari link medsos (TikTok/IG/YT/X/dll) via DM.',
        manualCommands: ['.dl', '.download'],
        ai: true,
        params: {
            url: { type: 'string', required: true, description: 'Link media.' },
            format: { type: 'string', required: false, enum: ['video', 'audio', 'document'], description: 'Format hasil.' },
            resolution: { type: 'string', required: false, enum: ['best', '1080p', '720p', '480p'], description: 'Resolusi video.' },
            file_name: { type: 'string', required: false, description: 'Nama file tanpa ekstensi.' }
        }
    },
    story: {
        name: 'story',
        label: 'WA Story',
        description: 'Siapkan video Story WA (maks 90 dtk, target 50-55 MB) dari video/dokumen/link; alur DM minta potongan/caption.',
        manualCommands: ['.story'],
        ai: true,
        mediaKinds: ['video', 'document'],
        params: {
            url: { type: 'string', required: false, description: 'Link video (opsional).' }
        }
    },
    sticker: {
        name: 'sticker',
        label: 'Stiker',
        description: 'Ubah gambar/video yang dikirim/dikutip jadi stiker WA.',
        manualCommands: ['.s', '.sticker'],
        ai: true,
        manualGroupOutput: true,
        manualGroupGating: false,
        mediaKinds: ['image', 'video'],
        params: {}
    },
    sticker_audio: {
        name: 'sticker_audio',
        label: 'Stiker Bersuara',
        description: 'Ubah video yang dikirim/dikutip jadi stiker WA bersuara.',
        manualCommands: ['.sa', '.stickeraudio'],
        ai: true,
        manualGroupOutput: true,
        manualGroupGating: false,
        mediaKinds: ['video'],
        params: {}
    },
    autoclip: {
        name: 'autoclip',
        label: 'Auto-Clip Video',
        description: 'Potong video/dokumen video jadi klip 9:16 otomatis.',
        manualCommands: ['.autoclip'],
        ai: true,
        mediaKinds: ['video', 'document'],
        params: {}
    },
    styleclip: {
        name: 'styleclip',
        label: 'Style Mimic TikTok',
        description: 'Edit video mengikuti gaya TikTok dari link referensi.',
        manualCommands: ['.styleclip'],
        ai: true,
        mediaKinds: ['video', 'document'],
        params: {
            url: { type: 'string', required: true, description: 'Link TikTok referensi.' }
        }
    },
    summarize: {
        name: 'summarize',
        label: 'Ringkas Teks',
        description: 'Ringkas teks/pesan yang dikutip.',
        manualCommands: ['.ringkas'],
        ai: true,
        params: {
            text: { type: 'string', required: false, description: 'Teks; kosong = pesan dikutip.' }
        }
    },
    translate: {
        name: 'translate',
        label: 'Terjemahkan',
        description: 'Terjemahkan teks/pesan kutipan ke bahasa tujuan.',
        manualCommands: ['.tr', '.translate'],
        ai: true,
        params: {
            language: { type: 'string', required: true, description: 'Bahasa tujuan (mis. Inggris, Jepang).' },
            text: { type: 'string', required: false, description: 'Teks; kosong = pesan dikutip.' }
        }
    },
    tts: {
        name: 'tts',
        label: 'Voice Note TTS',
        description: 'Buat voice note TTS bahasa Indonesia.',
        manualCommands: ['.tts'],
        ai: true,
        params: {
            text: { type: 'string', required: true, description: 'Teks yang diucapkan.' }
        }
    },
    tts_voice: {
        name: 'tts_voice',
        label: 'Ganti Suara TTS',
        description: 'Lihat/ganti suara TTS Gemini (khusus owner).',
        manualCommands: [],
        ai: true,
        params: {
            voice: { type: 'string', required: false, description: 'Nama suara (mis. Puck, Kore), "default" reset; kosong = lihat aktif.' }
        }
    },
    code_runner: {
        name: 'code_runner',
        label: 'Jalankan Kode',
        description: 'Jalankan kode di sandbox lalu kirim output (stdout/stderr/exit code).',
        manualCommands: ['.run', '.code'],
        ai: true,
        params: {
            code: { type: 'string', required: true, description: 'Kode sumber lengkap.' },
            language: { type: 'string', required: false, enum: ['js', 'python', 'rust', 'bash'], description: 'Bahasa pemrograman (default js).' }
        }
    },
    image_gen: {
        name: 'image_gen',
        label: 'Gambar / Meme',
        description: 'Buat gambar AI dari prompt atau meme dengan teks atas/bawah pada gambar.',
        manualCommands: [],
        ai: true,
        mediaKinds: ['image'],
        params: {
            prompt: { type: 'string', required: false, description: 'Deskripsi gambar/prompt AI.' },
            top_text: { type: 'string', required: false, description: 'Teks meme atas.' },
            bottom_text: { type: 'string', required: false, description: 'Teks meme bawah.' }
        }
    },
    ocr: {
        name: 'ocr',
        label: 'OCR & Dokumen',
        description: 'Ekstrak teks dari gambar/dokumen (PDF) yang dikirim/dikutip; instruksi opsional.',
        manualCommands: ['.ocr'],
        ai: true,
        mediaKinds: ['image', 'document'],
        params: {
            instruction: { type: 'string', required: false, description: 'Instruksi tambahan (mis. ringkas/ambil NIK).' },
            url: { type: 'string', required: false, description: 'Link gambar/PDF (opsional).' }
        }
    }
};

export function getToolByManualCommand(command) {
    const cmd = String(command || '').toLowerCase();
    for (const tool of Object.values(TOOL_REGISTRY)) {
        if ((tool.manualCommands || []).includes(cmd)) return tool;
    }
    return null;
}

export function getAiToolDefinitions() {
    return Object.values(TOOL_REGISTRY).filter((t) => t.ai).map((t) => ({
        name: t.name,
        description: t.description,
        params: t.params || {}
    }));
}

export function isGroupSafeAiTool(toolName) {
    const tool = TOOL_REGISTRY[String(toolName || '').trim()];
    return !!(tool && tool.ai && tool.groupSafe);
}

const TOOL_PROGRESS_TEXT = {
    web_search: '🔎 Mencari info di web...',
    maps_search: '📍 Mencari lokasi di Google Maps...',
    youtube_search: '🎬 Mencari video di YouTube...',
    social_search: '🔍 Mencari konten di TikTok/IG/Threads/FB/YouTube...',
    download: '⬇️ Menyiapkan pilihan download di DM...',
    story: '📱 Menyiapkan alur Story WhatsApp...',
    sticker: '🧩 Membuat stiker...',
    sticker_audio: '🔊 Membuat stiker bersuara...',
    autoclip: '✂️ Memproses auto-clip video...',
    styleclip: '🎞️ Memproses video gaya TikTok...',
    summarize: '📝 Meringkas teks...',
    translate: '🌐 Menerjemahkan teks...',
    tts: '🎙️ Membuat voice note...',
    tts_voice: '🎙️ Mengatur suara TTS...',
    code_runner: '⚙️ Menjalankan kode di sandbox...',
    image_gen: '🎨 Membuat gambar/meme...',
    ocr: '🔍 Membaca teks gambar/dokumen (OCR)...'
};

export function getToolProgressText(toolName, fallbackLabel = '') {
    const name = String(toolName || '').trim();
    if (TOOL_PROGRESS_TEXT[name]) return TOOL_PROGRESS_TEXT[name];
    const label = String(fallbackLabel || '').trim() || name || 'tool';
    return `⏳ Menjalankan ${label}...`;
}

export function parseToolChoiceInput(step, text) {
    const t = String(text || '').trim().toLowerCase();
    if (step === 'choose_type') {
        if (['1', 'opt_1', 'video', 'mp4'].includes(t)) return 'video';
        if (['2', 'opt_2', 'audio', 'mp3', 'musik'].includes(t)) return 'audio';
        if (['3', 'opt_3', 'document', 'doc', 'dokumen', 'file'].includes(t)) return 'document';
        return null;
    }
    if (step === 'choose_doc_format') {
        if (['1', 'doc_1', 'video', 'mp4'].includes(t)) return 'video';
        if (['2', 'doc_2', 'audio', 'mp3'].includes(t)) return 'audio';
        return null;
    }
    if (step === 'choose_res') {
        if (['1', 'res_1', 'best', 'otomatis', 'auto'].includes(t)) return 'best';
        if (['2', 'res_2', '1080p', '1080', 'fullhd', 'full hd'].includes(t)) return '1080p';
        if (['3', 'res_3', '720p', '720', 'hd'].includes(t)) return '720p';
        if (['4', 'res_4', '480p', '480'].includes(t)) return '480p';
        return null;
    }
    return null;
}

// Parser target command owner (.adduser/.deluser) yang mendukung nomor
// berformat (spasi/tanda hubung/+), tag mention, dan reply pengguna di grup.
export function parseOwnerUserTarget(rawText, command, options = {}) {
    const raw = String(rawText || '').trim();
    const cmd = String(command || '').trim().toLowerCase();
    let body = raw;
    if (cmd) {
        const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        body = raw.replace(new RegExp('^' + escaped + '(?![\\w.-])', 'i'), '').trim();
    }
    const mentioned = (Array.isArray(options.mentionedJids) ? options.mentionedJids : [])
        .map((j) => String(j || '').trim())
        .filter(Boolean);
    const quotedParticipant = String(options.quotedParticipant || '').trim();
    const ignore = new Set((Array.isArray(options.ignoreJids) ? options.ignoreJids : [])
        .map((j) => normalizeDigits(j))
        .filter(Boolean));
    const usableMentions = mentioned.filter((j) => !ignore.has(normalizeDigits(j)));
    const usableQuoted = quotedParticipant && !ignore.has(normalizeDigits(quotedParticipant)) ? quotedParticipant : '';

    const jidMatch = body.match(/\b\d+(?::\d+)?@(?:s\.whatsapp\.net|lid)\b/i);
    if (jidMatch) return { rawTarget: jidMatch[0], source: 'text' };
    const phoneMatch = body.match(/\+?\(?\d[\d\s().-]{7,}\d/);
    if (phoneMatch) {
        const candidate = phoneMatch[0].trim();
        const digits = normalizeDigits(candidate);
        if (digits.length >= 8) return { rawTarget: candidate, source: 'text' };
    }
    if (/(?:^|\s)@\S+/.test(body) && usableMentions.length) {
        return { rawTarget: usableMentions[0], source: 'mention' };
    }
    if (usableMentions.length) return { rawTarget: usableMentions[0], source: 'mention' };
    if (usableQuoted) return { rawTarget: usableQuoted, source: 'reply' };
    const mentionFallback = body.match(/^@([0-9]{8,})(?:@(?:lid|s\.whatsapp\.net))?$/i);
    if (mentionFallback) return { rawTarget: mentionFallback[1], source: 'mention-text' };
    return { rawTarget: body, source: body ? 'text' : 'none' };
}

export function isIngatanTargetToken(token) {
    const t = String(token || '').trim();
    if (!t) return false;
    return /^@?\+?\d{8,}(?:@(?:lid|s\.whatsapp\.net))?$/i.test(t);
}

// Parser command owner `.ingatan` (tanpa akses DB/network agar mudah diuji).
// Format:
//   .ingatan                                  -> daftar/ringkasan + bantuan
//   .ingatan <nomor>                          -> lihat ingatan & catatan orang
//   .ingatan <nomor> <catatan>                -> tambah catatan owner (unlimited)
//   .ingatan tambah <nomor> <catatan>         -> alias tambah catatan
//   .ingatan hapus <id>                       -> hapus satu catatan owner
//   .ingatan hapus <nomor> <id>               -> hapus catatan milik orang tertentu
//   .ingatan bersihkan <nomor>                -> hapus semua catatan owner orang
//   .ingatan reset <nomor>                    -> hapus riwayat AI orang (catatan tetap)
export function parseIngatanCommand(rawText) {
    const raw = String(rawText || '').trim().replace(/^\.ingatan\b/i, '').trim();
    if (!raw) return { action: 'list' };
    const firstSpace = raw.search(/\s/);
    const head = firstSpace === -1 ? raw : raw.slice(0, firstSpace);
    const rest = firstSpace === -1 ? '' : raw.slice(firstSpace + 1).trim();
    const sub = head.toLowerCase();
    const tokens = rest.split(/\s+/).filter(Boolean);

    if (sub === 'list' || sub === 'daftar') return { action: 'list' };
    if (sub === 'resetall' || sub === 'reset-all' || sub === 'clearall' || sub === 'clear-all' || (sub === 'reset' && tokens[0]?.toLowerCase() === 'all') || (sub === 'clear' && tokens[0]?.toLowerCase() === 'all')) {
        return { action: 'reset-all' };
    }
    if (sub === 'reset') {
        if (!isIngatanTargetToken(tokens[0])) return { action: 'invalid', hint: 'Format: `.ingatan reset <nomor>`' };
        return { action: 'reset', targetToken: tokens[0] };
    }
    if (sub === 'bersihkan' || sub === 'hapuscatatan' || sub === 'clear') {
        if (!isIngatanTargetToken(tokens[0])) return { action: 'invalid', hint: 'Format: `.ingatan bersihkan <nomor>`' };
        return { action: 'clear-notes', targetToken: tokens[0] };
    }
    if (sub === 'hapus' || sub === 'delete') {
        if (/^\d+$/.test(tokens[0] || '') && tokens.length === 1) {
            return { action: 'delete-note', noteId: Number(tokens[0]), targetToken: null };
        }
        if (isIngatanTargetToken(tokens[0]) && /^\d+$/.test(tokens[1] || '')) {
            return { action: 'delete-note', targetToken: tokens[0], noteId: Number(tokens[1]) };
        }
        return { action: 'invalid', hint: 'Format: `.ingatan hapus <id>` atau `.ingatan hapus <nomor> <id>`' };
    }
    if (sub === 'tambah' || sub === 'add') {
        const addMatch = rest.match(/^(\S+)\s+([\s\S]+)$/);
        if (!addMatch || !isIngatanTargetToken(addMatch[1])) {
            return { action: 'invalid', hint: 'Format: `.ingatan <nomor> <catatan>`' };
        }
        return { action: 'add-note', targetToken: addMatch[1], text: addMatch[2].trim() };
    }
    if (!isIngatanTargetToken(head)) {
        return { action: 'invalid', hint: 'Nomor/JID tidak valid. Contoh: `.ingatan 628xxxxxxxxxx <catatan>` atau `.ingatan 628xxxxxxxxxx`.' };
    }
    if (!rest) return { action: 'view', targetToken: head };
    return { action: 'add-note', targetToken: head, text: rest };
}

// ===== Deteksi permintaan ganti nama panggilan user =====
// Murni teks (tanpa DB) supaya mudah diuji. Mengembalikan nama yang diminta
// atau null bila bukan permintaan yang valid. Contoh yang dikenali:
//   "panggil aku Budi", "panggil aja saya mas Budi", "sebut aku Andi",
//   "nama saya Budi", "namaku Budi", "aku mau dipanggil Budi",
//   "call me Budi", "my name is Budi". Permintaan negatif ("jangan panggil
//   aku ...") diabaikan; bila ada permintaan positif setelahnya, dipakai itu.
const NAME_CHANGE_PATTERNS = [
    /\b(?:panggil(?:in)?|sebut(?:in)?|sapa(?:in)?)\s+(?:(?:aja|ajah|saja|dong|deh|ya|yah|tolong)\s+)?(?:aku|saya|gue|gua|gw|daku)(?:\s+(?:sebagai|jadi|menjadi|dengan|pakai|pake)\s+(?:nama\s+)?)?(?:\s+(?:aja|ajah|saja))?\s+([^,.;!?\n]+)/giu,
    /\b(?:aku|saya|gue|gua|gw|daku)\s+(?:(?:mau|ingin|pengen|pingin|bisa|boleh|biasa)\s+)?dipanggil\s+([^,.;!?\n]+)/giu,
    /\b(?:nama(?:ku|gue|gua|gw|saya)|nama\s+(?:aku|saya|gue|gua|gw))\b\s*(?:(?:adalah|itu|ialah|:)\s*)?([^,.;!?\n]+)/giu,
    /\b(?:call|refer\s+to|address)\s+me(?:\s+as)?\s+([^,.;!?\n]+)/giu,
    /\bmy\s+name(?:'s|\s+is)\s+([^,.;!?\n]+)/giu
];

const NAME_LEADING_FILLER = new Set([
    'aja', 'ajah', 'saja', 'dong', 'deh', 'ya', 'yah', 'kah', 'sih', 'kok',
    'sebagai', 'jadi', 'menjadi', 'dengan', 'pakai', 'pake', 'nama', 'adalah',
    'itu', 'ialah'
]);
const NAME_TRAILING_FILLER = new Set([
    'aja', 'ajah', 'saja', 'dong', 'deh', 'ya', 'yaa', 'yah', 'kah', 'kan',
    'sih', 'kok', 'loh', 'lho', 'lah', 'pun', 'please', 'pls', 'plis',
    'makasih', 'thanks', 'thank', 'trims', 'terima', 'kasih', 'mulai',
    'sekarang', 'dari', 'seterusnya', 'kedepan', 'depan', 'ke', 'terus',
    'kak', 'kakak', 'bang', 'abang', 'mas', 'mbak', 'mba', 'pak', 'bapak',
    'bu', 'ibu', 'bro', 'sis', 'gan', 'min', 'admin', 'ok', 'oke', 'okay',
    'yuk', 'yaudah', 'udah', 'sudah'
]);
const NAME_LEADING_REJECT = new Set([
    'kalau', 'kalo', 'klo', 'kalau', 'kapan', 'saat', 'waktu', 'ketika',
    'nanti', 'besok', 'sekarang', 'lagi', 'terus', 'lalu', 'biar', 'supaya',
    'agar', 'untuk', 'buat', 'sama', 'dengan', 'di', 'ke', 'dari', 'yang',
    'ini', 'itu', 'gak', 'nggak', 'ngga', 'tidak', 'tak', 'bukan', 'jangan',
    'jgn', 'dong', 'deh', 'ya', 'yah', 'aja', 'saja', 'please', 'pls',
    'when', 'if', 'after', 'before', 'later', 'back', 'again', 'once',
    'soon', 'tomorrow', 'today', 'tonight', 'now', 'okay', 'ok', 'maybe',
    'perhaps', 'not', 'no', 'siapa', 'apa', 'gimana', 'bagaimana', 'kenapa',
    'mengapa', 'mana', 'dimana', 'kemana'
]);
const NAME_INTERNAL_REJECT = new Set([
    'atau', 'or', 'dan', 'and', 'tapi', 'tetapi', 'namun', 'karena', 'karna',
    'soalnya', 'kalau', 'kalo', 'klo', 'jika', 'bila', 'supaya', 'biar',
    'agar', 'saat', 'waktu', 'ketika', 'nanti', 'besok', 'yang', 'di', 'ke',
    'dari', 'untuk', 'buat', 'dengan', 'sama', 'sebagai', 'jadi', 'adalah',
    'itu', 'ini', 'sih', 'kok', 'ya', 'yah', 'dong', 'deh'
]);

function isNegatedNameRequest(text, index) {
    const prefix = String(text || '').slice(Math.max(0, index - 48), index);
    const clause = prefix.split(/[,.!?;\n]/).pop() || '';
    return /(?:^|[^\p{L}\p{N}])(?:jangan|jgn|gak|nggak|ngga|tidak|tak|bukan|stop|berhenti|dont|don['’]t|do\s+not)\s+(?:(?:pernah|lagi|mau|ingin|usah|boleh)\s+)?$/iu.test(clause);
}

function cleanRequestedName(raw) {
    let text = String(raw || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
    text = text.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '');
    if (!text) return null;
    const tokens = text.split(/\s+/).filter(Boolean);
    while (tokens.length) {
        const first = tokens[0].toLowerCase().replace(/[^\p{L}\p{N}'-]/gu, '');
        if (!first || NAME_LEADING_FILLER.has(first)) { tokens.shift(); continue; }
        break;
    }
    let changed = true;
    while (tokens.length && changed) {
        changed = false;
        const last = tokens[tokens.length - 1].toLowerCase().replace(/[^\p{L}\p{N}'-]/gu, '');
        if (!last || NAME_TRAILING_FILLER.has(last)) { tokens.pop(); changed = true; }
    }
    if (!tokens.length || tokens.length > 3) return null;
    const clean = tokens.join(' ').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 30) return null;
    if (!/\p{L}/u.test(clean)) return null;
    if (!/^[\p{L}\p{N}_' .-]+$/u.test(clean)) return null;
    const words = clean.split(/\s+/).map((w) => w.toLowerCase().replace(/[^\p{L}\p{N}'-]/gu, ''));
    if (!words.length || NAME_LEADING_REJECT.has(words[0])) return null;
    if (words.some((w) => !w || NAME_INTERNAL_REJECT.has(w))) return null;
    return clean;
}

export function parseNameChangeRequest(text) {
    const src = String(text || '').slice(0, 400);
    if (!src.trim()) return null;
    const matches = [];
    for (const pattern of NAME_CHANGE_PATTERNS) {
        pattern.lastIndex = 0;
        let m;
        while ((m = pattern.exec(src)) !== null) {
            matches.push({ index: m.index, raw: m[1] });
            if (m.index === pattern.lastIndex) pattern.lastIndex++;
        }
    }
    matches.sort((a, b) => a.index - b.index);
    for (const match of matches) {
        if (isNegatedNameRequest(src, match.index)) continue;
        const name = cleanRequestedName(match.raw);
        if (name) return name;
    }
    return null;
}

// ===== Fase 17-19: Code Runner, Image/Meme, OCR =====
export const CODE_LANGUAGES = ['js', 'python', 'rust', 'bash'];

export function normalizeCodeLanguage(value) {
    const t = String(value || '').trim().toLowerCase().replace(/^[`'"]+|[`'"]+$/g, '');
    if (!t) return '';
    if (['js', 'javascript', 'node', 'nodejs', 'node.js', 'mjs', 'cjs'].includes(t)) return 'js';
    if (['py', 'python', 'python3', 'python2'].includes(t)) return 'python';
    if (['rs', 'rust', 'rustc', 'cargo'].includes(t)) return 'rust';
    if (['sh', 'bash', 'shell', 'zsh', 'terminal', 'console'].includes(t)) return 'bash';
    return '';
}

export function detectCodeLanguage(code) {
    const src = String(code || '');
    if (/^\s*#!.*\b(?:python|python3)\b/m.test(src)) return 'python';
    if (/^\s*#!.*\b(?:bash|sh|zsh)\b/m.test(src)) return 'bash';
    if (/\bfn\s+main\s*\(/.test(src) || /\blet\s+mut\b/.test(src) || /\bprintln!\s*\(/.test(src) || /^\s*(?:use\s+[a-zA-Z_]\w*::|extern\s+crate\s+\w+)/m.test(src)) return 'rust';
    if (/^\s*(?:const|let|var|function|console\.|export\s|import\s+\{|import\s+[\w$]+\s+from\b|require\s*\()/m.test(src)) return 'js';
    if (/^\s*(?:import\s+[a-zA-Z_]\w*(?:[.,]|\s*$)|\s*from\s+[a-zA-Z_][\w.]*\s+import\s+|def\s+[a-zA-Z_]\w*\s*\(|if\s+__name__\s*==)/m.test(src)) return 'python';
    if (/^\s*print\s*\(/m.test(src) && !/console\./.test(src) && !/=>/.test(src) && !/;\s*$/m.test(src)) return 'python';
    if (/^\s*(?:echo\s+|ls\b|cd\s+|cat\s+|mkdir\s+|grep\s+|curl\s+|wget\s+|sudo\s+|apt\s+|rm\s+|cp\s+|mv\s+)/m.test(src)) return 'bash';
    return 'js';
}

function extractFencedCode(raw) {
    const s = String(raw || '').trim();
    const closed = s.match(/^```([^\s`]*)[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/);
    if (closed) return { lang: closed[1], code: closed[2].trim() };
    const open = s.match(/^```([^\s`]*)[ \t]*\r?\n?([\s\S]*)$/);
    if (open) return { lang: open[1], code: open[2].replace(/```\s*$/, '').trim() };
    return null;
}

export function parseCodeRunCommand(rawText, quotedText = '') {
    const body = String(rawText || '').replace(/^\.(?:run|code)\b/i, '').trim();
    const quoted = String(quotedText || '').trim();
    let text = body || quoted;
    if (!text) {
        return { error: 'Kode masih kosong. Contoh: `.run python print("halo")` atau reply pesan berisi kode dengan `.run`.' };
    }
    if (body && quoted) {
        const onlyLang = normalizeCodeLanguage(body);
        if (onlyLang) {
            const f = extractFencedCode(quoted);
            const code = f ? f.code : quoted;
            if (!code) return { error: 'Kode yang di-quote kosong.' };
            return { language: onlyLang, code };
        }
    }
    const fenced = extractFencedCode(text);
    if (fenced) {
        if (!fenced.code) return { error: 'Kode di dalam blok ``` kosong.' };
        return { language: normalizeCodeLanguage(fenced.lang) || detectCodeLanguage(fenced.code), code: fenced.code };
    }
    const firstSpace = text.search(/\s/);
    const head = firstSpace === -1 ? text : text.slice(0, firstSpace);
    const rest = firstSpace === -1 ? '' : text.slice(firstSpace + 1).trim();
    const explicit = normalizeCodeLanguage(head);
    if (explicit) {
        if (!rest) return { error: `Kode ${explicit} masih kosong. Contoh: \`.run ${explicit} ...\`` };
        return { language: explicit, code: rest };
    }
    return { language: detectCodeLanguage(text), code: text.trim() };
}

export function parseMemeArgs(rawText) {
    const body = String(rawText || '').replace(/^\.meme\b/i, '').trim();
    if (!body) return { top_text: '', bottom_text: '' };
    const parts = body.split('|');
    if (parts.length === 1) return { top_text: parts[0].trim(), bottom_text: '' };
    return { top_text: (parts[0] || '').trim(), bottom_text: parts.slice(1).join('|').trim() };
}

export function escapeSvgXml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function wrapMemeText(text, maxCharsPerLine, maxLines = 99) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const maxChars = Math.max(4, Math.floor(Number(maxCharsPerLine) || 20));
    const words = clean.split(' ');
    const lines = [];
    let cur = '';
    for (const word of words) {
        const candidate = cur ? `${cur} ${word}` : word;
        if (candidate.length <= maxChars) { cur = candidate; continue; }
        if (cur) lines.push(cur);
        let rest = word;
        while (rest.length > maxChars) {
            lines.push(rest.slice(0, maxChars));
            rest = rest.slice(maxChars);
        }
        cur = rest;
    }
    if (cur) lines.push(cur);
    if (lines.length > maxLines) {
        const kept = lines.slice(0, maxLines);
        kept[maxLines - 1] = `${kept[maxLines - 1].slice(0, Math.max(1, maxChars - 1))}…`;
        return kept;
    }
    return lines;
}

export function layoutMemeBlock(text, width, height, maxLines = 3) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return { lines: [], fontSize: 0, lineHeight: 0 };
    const w = Math.max(120, Number(width) || 800);
    const h = Math.max(120, Number(height) || 800);
    const base = Math.max(18, Math.min(96, Math.round(w / 12)));
    const maxBlockHeight = Math.max(60, Math.round(h * 0.42));
    for (let fontSize = base; fontSize >= 14; fontSize -= 2) {
        const maxChars = Math.max(5, Math.floor(w / (fontSize * 0.58)));
        const allLines = wrapMemeText(clean, maxChars, 999);
        const lineHeight = Math.round(fontSize * 1.15);
        if (allLines.length <= maxLines && allLines.length * lineHeight <= maxBlockHeight) {
            return { lines: allLines, fontSize, lineHeight };
        }
    }
    const fontSize = 14;
    const maxChars = Math.max(5, Math.floor(w / (fontSize * 0.58)));
    const lineHeight = Math.round(fontSize * 1.15);
    return { lines: wrapMemeText(clean, maxChars, maxLines), fontSize, lineHeight };
}

function renderMemeTextElements(block, { width, height, position, pad }) {
    if (!block.lines.length) return [];
    const out = [];
    const strokeW = Math.max(2, Math.round(block.fontSize * 0.11));
    const baseY = position === 'top'
        ? pad + block.fontSize
        : height - pad - (block.lines.length - 1) * block.lineHeight;
    const x = Math.round(width / 2);
    const common = `x="${x}" text-anchor="middle" font-family="DejaVu Sans, Impact, Arial, Helvetica, sans-serif" font-weight="900" font-size="${block.fontSize}"`;
    for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < block.lines.length; i++) {
            const y = Math.round(baseY + i * block.lineHeight);
            const style = pass === 0
                ? `fill="#000000" stroke="#000000" stroke-width="${strokeW}" stroke-linejoin="round"`
                : 'fill="#ffffff"';
            out.push(`<text ${common} y="${y}" ${style}>${escapeSvgXml(block.lines[i])}</text>`);
        }
    }
    return out;
}

export function buildMemeOverlaySvg({ width, height, topText = '', bottomText = '' }) {
    const w = Math.max(1, Math.round(Number(width) || 1));
    const h = Math.max(1, Math.round(Number(height) || 1));
    const pad = Math.round(Math.min(w, h) * 0.04);
    const textWidth = Math.max(80, w - pad * 2);
    const top = layoutMemeBlock(topText, textWidth, h, 3);
    const bottom = layoutMemeBlock(bottomText, textWidth, h, 3);
    const elements = [
        ...renderMemeTextElements(top, { width: w, height: h, position: 'top', pad }),
        ...renderMemeTextElements(bottom, { width: w, height: h, position: 'bottom', pad })
    ];
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${elements.join('')}</svg>`;
}

export function buildTextCardSvg({ prompt = '', topText = '', bottomText = '', title = 'KARTU TEKS', footer = BOT_NAME }) {
    const W = 1080;
    const H = 1080;
    const pad = 76;
    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
    parts.push('<defs>');
    parts.push('<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f172a"/><stop offset="0.55" stop-color="#312e81"/><stop offset="1" stop-color="#1e1b4b"/></linearGradient>');
    parts.push('<linearGradient id="accent" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#38bdf8"/><stop offset="1" stop-color="#a78bfa"/></linearGradient>');
    parts.push('</defs>');
    parts.push(`<rect width="${W}" height="${H}" fill="url(#bg)"/>`);
    parts.push('<circle cx="930" cy="140" r="260" fill="#38bdf8" opacity="0.12"/>');
    parts.push('<circle cx="120" cy="960" r="300" fill="#a78bfa" opacity="0.12"/>');
    parts.push(`<rect x="44" y="44" width="${W - 88}" height="${H - 88}" rx="36" fill="none" stroke="#ffffff" stroke-opacity="0.16" stroke-width="3"/>`);
    parts.push(`<rect x="${pad}" y="${pad}" width="${W - pad * 2}" height="6" rx="3" fill="url(#accent)" opacity="0.9"/>`);
    parts.push(`<text x="${pad}" y="${pad + 46}" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" font-weight="700" letter-spacing="6" fill="#e2e8f0" opacity="0.88">${escapeSvgXml(String(title || 'KARTU TEKS').slice(0, 50))}</text>`);

    const cleanPrompt = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 900);
    const hasPrompt = cleanPrompt.length > 0;
    const hasTop = String(topText || '').trim().length > 0;
    const hasBottom = String(bottomText || '').trim().length > 0;

    if (hasTop) {
        const topBlock = layoutMemeBlock(topText, W - pad * 2, 560, 3);
        parts.push(...renderMemeTextElements(topBlock, { width: W, height: hasPrompt ? 540 : H, position: 'top', pad }));
    }
    if (hasPrompt) {
        let fontSize = hasTop || hasBottom ? 54 : 66;
        let lines = [];
        for (; fontSize >= 22; fontSize -= 2) {
            const maxChars = Math.max(8, Math.floor((W - pad * 2 - 40) / (fontSize * 0.56)));
            lines = wrapMemeText(cleanPrompt, maxChars, 999);
            const lineHeight = Math.round(fontSize * 1.22);
            if (lines.length * lineHeight <= (hasTop || hasBottom ? 330 : 520)) break;
        }
        const lineHeight = Math.round(fontSize * 1.22);
        const blockHeight = lines.length * lineHeight;
        const startY = (H - blockHeight) / 2 + fontSize * 0.85;
        for (let i = 0; i < lines.length; i++) {
            parts.push(`<text x="${W / 2}" y="${Math.round(startY + i * lineHeight)}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="${fontSize}" font-weight="700" fill="#f8fafc">${escapeSvgXml(lines[i])}</text>`);
        }
    }
    if (hasBottom) {
        const bottomBlock = layoutMemeBlock(bottomText, W - pad * 2, 560, 3);
        parts.push(...renderMemeTextElements(bottomBlock, { width: W, height: hasPrompt ? H - 80 : H, position: 'bottom', pad }));
    }
    if (!hasPrompt && !hasTop && !hasBottom) {
        parts.push(`<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="44" fill="#cbd5e1">(kosong)</text>`);
    }
    parts.push(`<text x="${W - pad}" y="${H - pad}" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#cbd5e1" opacity="0.75">${escapeSvgXml(String(footer || '').slice(0, 40))}</text>`);
    parts.push('</svg>');
    return parts.join('');
}

export function buildOcrPrompt(instruction = '') {
    const base = [
        'Ekstrak SEMUA teks yang terlihat pada gambar/dokumen ini dengan akurat, dalam bahasa aslinya.',
        'Pertahankan struktur (judul, baris, daftar, tabel sebagai baris), sertakan angka/penting/tanggal/kode penting.',
        'Tulis hanya hasil teksnya tanpa komentar pembuka/penutup. Jika tidak ada teks yang terbaca, tulis: Tidak ada teks yang terbaca.'
    ].join(' ');
    const extra = String(instruction || '').trim().slice(0, 800);
    return extra ? `${base}\n\nInstruksi tambahan dari pengguna: ${extra}. Ikuti instruksi tersebut untuk mengolah hasil ekstraksi.` : base;
}

export function formatCodeRunOutput(result = {}) {
    const language = String(result.language || 'js').toLowerCase();
    const maxEach = 1600;
    const clip = (s) => {
        const t = String(s || '').replace(/\r\n/g, '\n').trim();
        if (t.length <= maxEach) return t;
        return `${t.slice(0, maxEach)}\n… (dipotong; total ${t.length} karakter)`;
    };
    const lines = [`⚙️ *Kode dijalankan (${language.toUpperCase()})*`];
    if (result.spawnError) lines.push(`❌ ${result.spawnError}`);
    if (result.stage === 'compile') lines.push('❌ Kompilasi gagal');
    else if (result.timedOut) lines.push('⏱️ Timeout / dihentikan paksa');
    else lines.push(`Exit code: ${Number.isFinite(Number(result.exitCode)) ? Number(result.exitCode) : 1}`);
    if (Number.isFinite(Number(result.durationMs))) lines.push(`Durasi: ${(Math.round(Number(result.durationMs) / 10) / 100).toFixed(2)} dtk`);
    const out = clip(result.stdout);
    const err = clip(result.stderr);
    if (out) lines.push('', '📤 stdout:', out);
    if (err) lines.push('', '📥 stderr:', err);
    if (!out && !err) lines.push('', '(tidak ada output)');
    return lines.join('\n').slice(0, 5900);
}
