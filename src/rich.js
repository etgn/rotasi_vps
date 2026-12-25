// ===== src/rich.js — Helper Rich Response HTML Baileys =====
// Mengirim kartu HTML interaktif native WhatsApp (botForwardedMessage →
// richResponseMessage → unifiedResponse GenAIaeacdsnwHtmlPrimitive) lewat
// sock.relayMessage. Tidak butuh paket eksternal; hanya crypto bawaan Node.
//
// Jika socket tidak mendukung relayMessage / pengiriman gagal, sendRichOrPlain
// otomatis membalas teks biasa (fallback) agar .sv tidak pernah diam saja.

import crypto from 'crypto';
import { generateWAMessageFromContent } from '@whiskeysockets/baileys';

export const RICH_BOT_JID = '867051314767696@bot';
export const RICH_HTML_TYPENAME = 'GenAIaeacdsnwHtmlPrimitive';
// Beberapa versi WhatsApp Android belum mengenali typename GenAIaeacdsnwHtmlPrimitive
// (hanya menampilkan "pesan tidak didukung"). Typename demo FOAHtmlPrimitiveDemoDONOTUSE
// adalah bypass yang dipakai fork Baileys komunitas agar primitif HTML tetap dirender.
export const RICH_HTML_TYPENAME_COMPAT = 'FOAHtmlPrimitiveDemoDONOTUSE';
export const RICH_SECTION_TYPENAME = 'GenAIUnifiedResponseSection';
export const RICH_HTML_BUDGET_BYTES = 960 * 1024;

function randomB64(length) {
    return crypto.randomBytes(length).toString('base64');
}

// Metadata verifikasi palsu (hanya penanda struktur) — tanpanya sebagian klien
// menolak botForwardedMessage sebagai pesan tidak didukung.
function makeVerificationMetadata() {
    return {
        proofs: [
            {
                version: 1,
                useCase: 1,
                signature: randomB64(64),
                certificateChain: [randomB64(684), randomB64(892)],
            },
        ],
    };
}

export class RichUnsupportedError extends Error {
    constructor(message = 'Socket tidak mendukung relayMessage untuk Rich Response HTML.') {
        super(message);
        this.name = 'RichUnsupportedError';
        this.code = 'RICH_UNSUPPORTED';
    }
}

function stringifyEscaped(obj) {
    return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function wireBytesOf(html) {
    return Buffer.byteLength(
        JSON.stringify(String(html)).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')),
        'utf8',
    );
}

function newMessageId() {
    return '3EB0' + crypto.randomBytes(9).toString('hex').toUpperCase();
}

/**
 * Bangun objek pesan Rich Response HTML (tanpa mengirim).
 * @param {{title?: string, label?: string, html: string, url?: string, trustedSources?: string[]}} opts
 */
export function buildRichHtmlMessage({ title = '', label = '', html, url = '', trustedSources = [], typename = process.env.SV_RICH_TYPENAME || RICH_HTML_TYPENAME_COMPAT } = {}) {
    if (typeof html !== 'string' || !html.trim()) throw new TypeError('Rich HTML membutuhkan string html yang tidak kosong.');
    const wireBytes = wireBytesOf(html);
    if (wireBytes > RICH_HTML_BUDGET_BYTES) {
        const err = new Error(`HTML terlalu besar untuk Rich Response (${Math.round(wireBytes / 1024)} KB > ${Math.round(RICH_HTML_BUDGET_BYTES / 1024)} KB).`);
        err.code = 'RICH_TOO_LARGE';
        throw err;
    }
    if (url && !/^https?:\/\//i.test(String(url))) throw new TypeError('url Rich HTML harus http(s)://');
    const responseId = crypto.randomUUID();
    const botResponseId = crypto.randomUUID();
    const trusted = Array.isArray(trustedSources) ? trustedSources.map(String).filter(Boolean) : [];
    const section = {
        __typename: RICH_SECTION_TYPENAME,
        view_model: {
            primitive: {
                payload: html,
                ...(url ? { url: String(url) } : {}),
                trusted_sources: trusted,
                __typename: String(typename || RICH_HTML_TYPENAME_COMPAT),
            },
            __typename: 'GenAISingleLayoutViewModel',
        },
    };
    const unified = {
        response_id: responseId,
        sections: [section],
    };
    const submessages = label
        ? [{ messageType: 2, messageText: String(label).slice(0, 12000) }]
        : [];
    const message = {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
            botMetadata: {
                ...(title ? { messageDisclaimerText: String(title).slice(0, 300) } : {}),
                verificationMetadata: makeVerificationMetadata(),
                botResponseId,
            },
        },
        botForwardedMessage: {
            message: {
                richResponseMessage: {
                    messageType: 1,
                    submessages,
                    unifiedResponse: {
                        data: Buffer.from(stringifyEscaped(unified), 'utf8').toString('base64'),
                    },
                    contextInfo: {
                        forwardingScore: 1,
                        isForwarded: true,
                        forwardedAiBotMessageInfo: { botJid: RICH_BOT_JID },
                        forwardOrigin: 4,
                    },
                },
            },
        },
    };
    return { message, responseId, botResponseId, messageId: newMessageId(), wireBytes };
}

export function supportsRichHtml(sock) {
    return !!(sock && typeof sock.relayMessage === 'function');
}

/**
 * Kirim kartu Rich Response HTML lewat sock.relayMessage.
 * Melempar error (RichUnsupportedError / RICH_TIMEOUT / error relay) jika gagal.
 */
export async function sendRichHtml(sock, jid, opts = {}) {
    if (!jid) throw new TypeError('sendRichHtml membutuhkan jid tujuan.');
    if (!supportsRichHtml(sock)) throw new RichUnsupportedError();
    const built = buildRichHtmlMessage(opts);
    // generateWAMessageFromContent melakukan normalisasi proto (WAProto.Message.create)
    // seperti payload Rich Response yang terbukti; relayMessage butuh objek proto ini.
    const full = generateWAMessageFromContent(jid, built.message, { messageId: built.messageId });
    const wireMessage = full?.message || built.message;
    const wireMessageId = full?.key?.id || built.messageId;
    let timer = null;
    try {
        await Promise.race([
            Promise.resolve(sock.relayMessage(jid, wireMessage, { messageId: wireMessageId })),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const err = new Error('Timeout mengirim Rich Response HTML.');
                    err.code = 'RICH_TIMEOUT';
                    reject(err);
                }, 15000);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
    // Follow-up MESSAGE_EDIT (protocolMessage type 14) — bentuk wire yang terbukti
    // memaksa klien merender ulang rich response; kegagalan edit tidak membatalkan kirim.
    if (process.env.SV_RICH_BYPASS_EDIT !== '0') {
        try {
            const editContent = {
                botForwardedMessage: {
                    message: {
                        protocolMessage: {
                            key: { remoteJid: jid, fromMe: true, id: wireMessageId },
                            type: 14,
                            editedMessage: wireMessage,
                        },
                    },
                },
            };
            const editFull = generateWAMessageFromContent(jid, editContent, { messageId: newMessageId() });
            const editId = editFull?.key?.id || newMessageId();
            const editMessage = editFull?.message || editContent;
            let editTimer = null;
            try {
                await Promise.race([
                    Promise.resolve(sock.relayMessage(jid, editMessage, { messageId: editId })),
                    new Promise((_, reject) => {
                        editTimer = setTimeout(() => {
                            const err = new Error('Timeout mengirim edit Rich Response HTML.');
                            err.code = 'RICH_EDIT_TIMEOUT';
                            reject(err);
                        }, 10000);
                    }),
                ]);
            } finally {
                if (editTimer) clearTimeout(editTimer);
            }
        } catch (editErr) {
            console.warn('⚠️ [rich] follow-up edit gagal (diabaikan):', editErr?.message || editErr);
        }
    }
    return { ...built, messageId: wireMessageId, message: wireMessage };
}

/**
 * Coba kirim kartu Rich HTML; kalau gagal, balas teks biasa (fallback).
 * @returns {Promise<{mode:'rich'|'text', messageId?:string, responseId?:string, wireBytes?:number, error?:string}>}
 */
export async function sendRichOrPlain(sock, jid, opts = {}) {
    const fallbackText = String(opts.fallbackText || opts.label || '').trim() || 'Status VPS belum tersedia.';
    try {
        const built = await sendRichHtml(sock, jid, opts);
        return { mode: 'rich', messageId: built.messageId, responseId: built.responseId, wireBytes: built.wireBytes };
    } catch (err) {
        const reason = err?.message || String(err);
        try {
            await sock.sendMessage(jid, { text: fallbackText });
        } catch (sendErr) {
            console.error('❌ [rich] fallback teks juga gagal:', sendErr?.message || sendErr);
            throw sendErr;
        }
        return { mode: 'text', error: reason };
    }
}

/** Decode payload Rich HTML untuk pengujian lokal (bukan untuk runtime). */
export function decodeRichHtmlMessage(message) {
    const rich = message?.botForwardedMessage?.message?.richResponseMessage;
    if (!rich) throw new Error('bukan pesan Rich Response');
    const dataField = rich.unifiedResponse?.data;
    const raw = Buffer.isBuffer(dataField)
        ? dataField.toString('utf8')
        : Buffer.from(String(dataField || ''), 'base64').toString('utf8');
    const unified = JSON.parse(raw);
    return {
        responseId: unified.response_id,
        sections: unified.sections,
        submessages: rich.submessages || [],
        disclaimer: message?.messageContextInfo?.botMetadata?.messageDisclaimerText || '',
        contextInfo: rich.contextInfo || {},
    };
}

export default { sendRichHtml, sendRichOrPlain, buildRichHtmlMessage, supportsRichHtml, decodeRichHtmlMessage };
