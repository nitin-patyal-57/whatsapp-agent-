import fs from 'node:fs';
import cron from 'node-cron';
import { config } from './config.js';
import * as db from './db.js';
import { createLlm } from './llm.js';
import { connect, downloadMessageMedia } from './whatsapp.js';
import { handleMessage } from './pipeline.js';
import { generateMorningBrief, generatePreMeetingReminder, generateEveningBrief } from './briefings.js';
import { runHealthCheck } from './health.js';
import { runBackup } from './backup.js';
import { startDashboard } from './dashboard.js';
import { createDriveSync } from './drive.js';

db.openDb();
const llm = createLlm();
const driveSync = createDriveSync({ cfg: config, log: console.log });
let sock = null;
let waLogger = null;
let schedulersStarted = false;
const waState = { state: 'connecting', phone: null, jid: null, qrAscii: null, detail: 'Starting...' };
const recentSentIds = new Set();
const recentSentPayloads = new Map();

function trackSent(res) {
  const id = res?.key?.id;
  if (!id) return;
  recentSentIds.add(id);
  if (recentSentIds.size > 500) {
    const first = recentSentIds.values().next().value;
    recentSentIds.delete(first);
  }
}

function trackSentPayload(jid, text) {
  if (!jid || typeof text !== 'string' || !text) return;
  const key = `${jid}|${text}`;
  recentSentPayloads.set(key, Date.now());
  if (recentSentPayloads.size > 200) {
    const cutoff = Date.now() - 30_000;
    for (const [k, ts] of recentSentPayloads) {
      if (ts < cutoff) recentSentPayloads.delete(k);
    }
  }
}

const ctx = {
  llm,
  config,
  driveSync,
  botJids: [],
  recentSentIds,
  isRecentEcho(jid, text) {
    if (!jid || typeof text !== 'string' || !text) return false;
    const key = `${jid}|${text}`;
    const ts = recentSentPayloads.get(key);
    if (!ts) return false;
    if (Date.now() - ts > 30_000) {
      recentSentPayloads.delete(key);
      return false;
    }
    return true;
  },
  log: (line) => console.log(line),
  async downloadMedia(msg) {
    return downloadMessageMedia(msg, { sock, logger: waLogger, onLog: (line) => console.log(line) });
  },
  async send(jid, payload, quoted) {
    if (!sock) throw new Error('WhatsApp is not connected yet');
    let content;
    if (payload && typeof payload === 'object' && payload.document) {
      const doc = payload.document;
      if (!doc.filePath || !fs.existsSync(doc.filePath)) {
        throw new Error(`File no longer exists on disk: ${doc.filePath || doc.fileName}`);
      }
      content = {
        document: fs.readFileSync(doc.filePath),
        fileName: doc.fileName || 'file',
        mimetype: doc.mimeType || 'application/octet-stream'
      };
    } else if (typeof payload === 'string') {
      content = { text: payload };
      trackSentPayload(jid, payload);
    } else {
      content = payload;
    }
    const res = await sock.sendMessage(jid, content, quoted ? { quoted } : undefined);
    trackSent(res);
    return res;
  }
};

const mode = (config.mode || config.rules.mode || 'log').toLowerCase();
const modeLine = {
  log: 'LOG ONLY — reads and stores everything, never replies',
  draft: 'DRAFT — writes a suggested reply and sends it to you, never posts to the group',
  auto: 'AUTO — replies in the group by itself'
}[mode] || mode;

console.log('--------------------------------------------------');
console.log(' WhatsApp AI Agent');
console.log(` mode       : ${modeLine}`);
console.log(` model      : ${config.llm.model} @ ${config.llm.base_url}`);
console.log(` database   : data/agent.db (SQLite)`);
console.log(` events     : ${JSON.stringify(db.stats())}`);
console.log('--------------------------------------------------');
if (!config.llm.apiKey) console.log(' ! LLM_API_KEY is empty — replies and extraction will fail until you add it.\n');

if (config.dashboard?.enabled !== false) {
  startDashboard({
    ctx,
    getState: () => waState
  });
}

// ---- Start schedulers ----
function startSchedulers() {
  if (schedulersStarted) return;
  schedulersStarted = true;

  // Health check every N minutes (5-field cron)
  const healthInterval = config.health.check_interval_seconds ?? 300;
  const healthMinutes = Math.max(1, Math.floor(healthInterval / 60));
  cron.schedule(`*/${healthMinutes} * * * *`, () => {
    runHealthCheck();
  });

  // Morning brief
  if (config.briefings.morning?.enabled) {
    const [hh, mm] = config.briefings.morning.time.split(':').map(Number);
    cron.schedule(`${mm} ${hh} * * *`, () => {
      generateMorningBrief(ctx);
    }, { timezone: config.briefings.morning.timezone ?? 'Asia/Kolkata' });
  }

  // Pre-meeting reminder (every 5 minutes)
  if (config.briefings.pre_meeting?.enabled) {
    cron.schedule('*/5 * * * *', () => {
      generatePreMeetingReminder(ctx);
    });
  }

  // Evening brief
  if (config.briefings.evening?.enabled) {
    const [eh, em] = config.briefings.evening.time.split(':').map(Number);
    cron.schedule(`${em} ${eh} * * *`, () => {
      generateEveningBrief(ctx);
    }, { timezone: config.briefings.evening.timezone ?? 'Asia/Kolkata' });
  }

  // Nightly backup
  if (config.backups.enabled) {
    cron.schedule(config.backups.schedule, () => {
      runBackup();
    });
  }

  // Periodic Google Drive sync (files, chat logs, and agent.db snapshot)
  if (config.google_drive?.enabled !== false) {
    const driveMin = Math.max(1, Number(config.google_drive?.sync_interval_minutes ?? 5));
    cron.schedule(`*/${driveMin} * * * *`, () => {
      driveSync.syncAll().catch(() => {});
    });
  }

  console.log('Schedulers started (health, briefings, backup, google-drive).');
}

await connect({
  onQr: ({ ascii }) => {
    waState.qrAscii = ascii;
    waState.state = 'qr';
    waState.detail = 'Waiting for QR scan';
  },
  onStatus: (status) => {
    Object.assign(waState, status);
    if (status.state === 'connected') waState.qrAscii = null;
  },
  onReady: async (s) => {
    sock = s;
    ctx.botJids = [s.user?.id, s.user?.lid].filter(Boolean);
    console.log(`Connected as ${s.user?.id?.split(':')[0] || 'unknown'} — listening.`);
    try {
      const groups = await s.groupFetchAllParticipating();
      const entries = Object.values(groups || {});
      for (const g of entries) {
        if (g?.id) db.upsertChat({ jid: g.id, name: g.subject || null, is_group: 1 });
      }
      if (entries.length) {
        console.log(`Discovered ${entries.length} WhatsApp group(s) (not stored until authorized with /allow).`);
      }
    } catch { /* group discovery is best-effort */ }
    console.log('Tip: Open "Message Yourself" on WhatsApp and send /chats or ask any question!');
    startSchedulers();
  },
  onMessage: async (msg, meta) => {
    if (meta?.logger) waLogger = meta.logger;
    const who = msg.groupName || (msg.isGroup ? msg.groupJid : (msg.senderName || 'DM'));
    const stamp = new Date(msg.ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    if (msg.text) console.log(`[${stamp}] ${who} | ${msg.senderName || 'unknown'}: ${msg.text.slice(0, 100)}`);
    else if (msg.hasMedia) console.log(`[${stamp}] ${who} | ${msg.senderName || 'unknown'}: [${msg.kind}]`);

    const res = await handleMessage(ctx, msg);
    if (res.reason && !res.reason.startsWith('no trigger') && res.reason !== 'own message' && res.reason !== 'bot echo' && !res.reason.startsWith('command')) {
      console.log(`   (${res.reason})`);
    }
  }
});

process.on('SIGINT', () => {
  console.log('\nStopping. Data is saved in data/agent.db — run again any time.');
  db.closeDb();
  process.exit(0);
});
