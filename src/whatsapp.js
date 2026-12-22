import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  downloadMediaMessage
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import fs from 'node:fs';
import path from 'node:path';
import { AUTH_DIR, ensureDirs, DATA_DIR } from './config.js';

const MEDIA_KINDS = new Set([
  'imageMessage',
  'videoMessage',
  'documentMessage',
  'audioMessage',
  'stickerMessage',
  'ptvMessage'
]);

const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/zip': '.zip',
  'text/csv': '.csv',
  'text/plain': '.txt'
};

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 4 && m; i++) {
    const next =
      m.deviceSentMessage?.message ||
      m.ephemeralMessage?.message ||
      m.viewOnceMessage?.message ||
      m.viewOnceMessageV2?.message ||
      m.viewOnceMessageV2Extension?.message ||
      m.documentWithCaptionMessage?.message ||
      m.associatedChildMessage?.message ||
      m.groupStatusMentionMessage?.message ||
      m.editedMessage?.message;
    if (!next) break;
    m = next;
  }
  return m || {};
}

export function textOf(message) {
  const m = unwrap(message);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  );
}

export function normalizeMessage(raw) {
  const m = unwrap(raw.message);
  const jid = raw.key?.remoteJid || '';
  const isGroup = jid.endsWith('@g.us');
  const kind = Object.keys(m || {}).find((k) => k !== 'messageContextInfo' && k !== 'senderKeyDistributionMessage') || 'unknown';
  const ctx =
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    {};
  const mediaMsg = MEDIA_KINDS.has(kind) ? m[kind] : null;
  const rawSender = isGroup ? raw.key?.participant || null : jid;
  const altSender = isGroup ? raw.key?.participantAlt || null : raw.key?.remoteJidAlt || null;
  const senderJid =
    rawSender && rawSender.endsWith('@lid') && altSender && altSender.endsWith('@s.whatsapp.net')
      ? altSender
      : rawSender;
  return {
    waId: raw.key?.id,
    groupJid: jid,
    groupName: null,
    senderJid,
    senderAltJid: altSender,
    senderName: raw.pushName || null,
    ts: Number(raw.messageTimestamp) * 1000 || Date.now(),
    text: textOf(raw.message),
    kind,
    hasMedia: Boolean(mediaMsg),
    fromMe: !!raw.key?.fromMe,
    isGroup,
    mentioned: ctx.mentionedJid || [],
    forwarded: !!ctx.isForwarded,
    raw,
    mediaFilePath: null,
    mediaFileName: null,
    mediaMimeType: null,
    mediaFileSize: null,
    mediaWidth: mediaMsg?.width ?? null,
    mediaHeight: mediaMsg?.height ?? null,
    mediaDuration: mediaMsg?.seconds ?? null
  };
}

export async function downloadMessageMedia(msg, { sock, logger, onLog = console.log } = {}) {
  if (!msg?.hasMedia || !msg?.raw?.message) return false;
  const m = unwrap(msg.raw.message);
  const mediaObj = m[msg.kind];
  if (!mediaObj) return false;

  try {
    const mediaBuffer = await downloadMediaMessage(
      msg.raw,
      'buffer',
      {},
      sock ? { logger, reuploadRequest: sock.updateMediaMessage } : {}
    );
    if (!mediaBuffer) return false;

    const mediaDir = path.join(DATA_DIR, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });

    const mimeType = mediaObj.mimetype || 'application/octet-stream';
    const baseMime = mimeType.split(';')[0].trim().toLowerCase();
    const rawName = mediaObj.fileName || mediaObj.title || `${msg.kind.replace('Message', '')}-${msg.ts || Date.now()}`;
    const safeDisplayName = String(rawName).replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 120);
    const existingExt = path.extname(safeDisplayName);
    const ext = existingExt || MIME_EXT[baseMime] || '.bin';
    const displayName = existingExt ? safeDisplayName : `${safeDisplayName}${ext}`;

    const safeId = String(msg.waId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_');
    const diskName = `${Date.now()}-${safeId}${ext}`;
    const filePath = path.join(mediaDir, diskName);
    fs.writeFileSync(filePath, mediaBuffer);

    msg.mediaFilePath = filePath;
    msg.mediaFileName = displayName;
    msg.mediaMimeType = mimeType;
    msg.mediaFileSize = mediaBuffer.length;
    onLog?.(`   Media saved: ${msg.mediaFileName} (${msg.mediaFileSize} bytes, ${mimeType})`);
    return true;
  } catch (err) {
    onLog?.(`   Media download failed: ${err.message}`);
    return false;
  }
}

export async function connect({
  authDir = AUTH_DIR,
  label = 'WhatsApp',
  exitOnLoggedOut = true,
  onMessage,
  onReady,
  onQr,
  onStatus,
  onLog = console.log
}) {
  ensureDirs();
  const logger = pino({ level: 'warn' });
  let attempt = 0;

  async function start() {
    fs.mkdirSync(authDir, { recursive: true });
    onStatus?.({ state: 'connecting', detail: `Starting ${label}...` });
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    const groupNames = new Map();
    async function groupName(jid) {
      if (groupNames.has(jid)) return groupNames.get(jid);
      try {
        const meta = await sock.groupMetadata(jid);
        groupNames.set(jid, meta.subject);
        return meta.subject;
      } catch {
        return null;
      }
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      if (qr) {
        console.log(`\n[${label}] Scan this QR with WhatsApp on your phone:`);
        console.log('  WhatsApp > Settings > Linked devices > Link a device\n');
        qrcode.generate(qr, { small: true });
        qrcode.generate(qr, { small: true }, (ascii) => {
          onQr?.({ raw: qr, ascii });
        });
        onStatus?.({ state: 'qr', detail: `${label}: Waiting for QR scan` });
      }
      if (connection === 'open') {
        attempt = 0;
        const phone = sock.user?.id?.split(':')[0] || 'unknown';
        onLog(`[${label}] Connected as ${phone} — listening.\n`);
        onStatus?.({ state: 'connected', phone, jid: sock.user?.id || null, detail: `Connected as ${phone}` });
        await onReady?.(sock);
      }
      if (connection === 'close') {
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          onStatus?.({ state: 'logged_out', detail: `${label}: Logged out. Re-pair required.` });
          onLog(`[${label}] Logged out. Delete ${path.basename(authDir)} and restart to re-pair.`);
          if (exitOnLoggedOut) process.exit(0);
          return;
        }
        attempt += 1;
        const wait = Math.min(30000, 2000 * attempt);
        onStatus?.({ state: 'reconnecting', detail: `Closed (code ${code}). Reconnecting in ${wait / 1000}s...` });
        onLog(`[${label}] Connection closed (code ${code}). Reconnecting in ${wait / 1000}s...`);
        setTimeout(() => start().catch((e) => onLog(`[${label}] Reconnect failed: ` + e.message)), wait);
      }
    });

    async function processIncomingRaw(raw) {
      const jid = raw?.key?.remoteJid || '';
      if (!jid || jid === 'status@broadcast' || jid.endsWith('@newsletter') || !raw?.message) return;
      const msg = normalizeMessage(raw);
      if (msg.isGroup) msg.groupName = await groupName(msg.groupJid);
      if (msg.senderJid && msg.senderJid.endsWith('@lid')) {
        try {
          const pn = await sock.signalRepository?.lidMapping?.getPNForLID(msg.senderJid);
          if (pn) {
            const cleanPn = pn.replace(/:\d+@/, '@');
            if (!msg.senderAltJid) msg.senderAltJid = cleanPn;
            if (cleanPn.endsWith('@s.whatsapp.net')) msg.senderJid = cleanPn;
          }
        } catch { /* ignore lid lookup errors */ }
      }

      try {
        await onMessage(msg, { sock, logger });
      } catch (err) {
        onLog(`handler error: ${err.message}`);
      }
    }

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      const recentCutoff = Date.now() - 10 * 60 * 1000;
      for (const raw of messages || []) {
        if (type === 'append') {
          const msgTs = Number(raw?.messageTimestamp) * 1000 || 0;
          if (!msgTs || msgTs < recentCutoff) continue;
        }
        await processIncomingRaw(raw);
      }
    });

    // Capture decrypted retries / placeholder-resend updates that arrive via messages.update
    sock.ev.on('messages.update', async (updates) => {
      for (const u of updates || []) {
        if (!u?.update?.message) continue;
        await processIncomingRaw({
          key: u.key,
          message: u.update.message,
          messageTimestamp: u.update.messageTimestamp || Math.floor(Date.now() / 1000),
          pushName: u.update.pushName
        });
      }
    });

    return sock;
  }

  return start();
}
