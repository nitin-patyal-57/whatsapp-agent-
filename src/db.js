import fs from 'node:fs';
import mod from 'node-sqlite3-wasm';
import { DB_PATH, ensureDirs, DATA_DIR } from './config.js';

const { Database } = mod;
let db = null;

/* ------------------------------------------------------------------ */
/*  Schema — matches the design document exactly                      */
/* ------------------------------------------------------------------ */

const SCHEMA = [
  // ---- schema version tracking ----
  `CREATE TABLE IF NOT EXISTS schema_migrations (
     version INTEGER PRIMARY KEY,
     applied_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
   )`,

  // ---- chats ----
  `CREATE TABLE IF NOT EXISTS chats (
     jid            TEXT PRIMARY KEY,
     name           TEXT,
     is_group       INTEGER NOT NULL DEFAULT 0,
     managed        INTEGER NOT NULL DEFAULT 0,
     source         TEXT NOT NULL DEFAULT 'baileys',
     first_seen_at  INTEGER NOT NULL,
     last_seen_at   INTEGER NOT NULL,
     message_count  INTEGER NOT NULL DEFAULT 0,
     metadata       TEXT,
     created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     updated_at     INTEGER NOT NULL DEFAULT (strftime('%s','now'))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_chats_is_group ON chats(is_group)`,

  // ---- contacts ----
  `CREATE TABLE IF NOT EXISTS contacts (
     jid             TEXT PRIMARY KEY,
     name            TEXT,
     phone           TEXT,
     is_saved        INTEGER NOT NULL DEFAULT 0,
     is_business     INTEGER NOT NULL DEFAULT 0,
     is_vip          INTEGER NOT NULL DEFAULT 0,
     is_blocked      INTEGER NOT NULL DEFAULT 0,
     classification  TEXT NOT NULL DEFAULT 'unknown',
     metadata        TEXT,
     first_seen_at   INTEGER NOT NULL,
     last_seen_at    INTEGER NOT NULL,
     created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     updated_at      INTEGER NOT NULL DEFAULT (strftime('%s','now'))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_contacts_classification ON contacts(classification)`,
  `CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone)`,

  // ---- messages ----
  `CREATE TABLE IF NOT EXISTS messages (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     wa_message_id  TEXT UNIQUE,
     chat_jid       TEXT NOT NULL,
     sender_jid     TEXT NOT NULL,
     sender_name    TEXT,
     text           TEXT,
     kind           TEXT NOT NULL DEFAULT 'text',
     from_me        INTEGER NOT NULL DEFAULT 0,
     mentioned      TEXT,
     forwarded      INTEGER NOT NULL DEFAULT 0,
     ts             INTEGER NOT NULL,
     created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (chat_jid)  REFERENCES chats(jid),
     FOREIGN KEY (sender_jid) REFERENCES contacts(jid)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_chat_ts  ON messages(chat_jid, ts)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_sender   ON messages(sender_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_wa_id    ON messages(wa_message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_ts       ON messages(ts)`,

  // ---- messages_fts (FTS5 standalone; kept in sync via triggers) ----
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
     id,
     text,
     sender_name,
     tokenize = 'unicode61'
   )`,

  // Keep FTS in sync with messages (standalone FTS5 uses DELETE, not content='...' delete command)
  `DROP TRIGGER IF EXISTS messages_ad`,
  `DROP TRIGGER IF EXISTS messages_au`,
  `CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
     INSERT INTO messages_fts(id, text, sender_name) VALUES (new.id, new.text, new.sender_name);
   END`,
  `CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
     DELETE FROM messages_fts WHERE id = old.id;
   END`,
  `CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
     DELETE FROM messages_fts WHERE id = old.id;
     INSERT INTO messages_fts(id, text, sender_name) VALUES (new.id, new.text, new.sender_name);
   END`,

  // ---- media ----
  `CREATE TABLE IF NOT EXISTS media (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     message_id   INTEGER NOT NULL,
     chat_jid     TEXT NOT NULL,
     mime_type    TEXT,
     file_name    TEXT,
     file_path    TEXT,
     file_size    INTEGER,
     caption      TEXT,
     width        INTEGER,
     height       INTEGER,
     duration     INTEGER,
     downloaded   INTEGER NOT NULL DEFAULT 0,
     downloaded_at INTEGER,
     created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (message_id) REFERENCES messages(id),
     FOREIGN KEY (chat_jid)   REFERENCES chats(jid)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_media_message ON media(message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_media_chat    ON media(chat_jid)`,

  // ---- members (group rosters) ----
  `CREATE TABLE IF NOT EXISTS members (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_jid  TEXT NOT NULL,
     contact_jid TEXT NOT NULL,
     role      TEXT NOT NULL DEFAULT 'member',
     joined_at INTEGER,
     is_active INTEGER NOT NULL DEFAULT 1,
     UNIQUE(chat_jid, contact_jid),
     FOREIGN KEY (chat_jid)   REFERENCES chats(jid),
     FOREIGN KEY (contact_jid) REFERENCES contacts(jid)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_members_chat   ON members(chat_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_members_contact ON members(contact_jid)`,

  // ---- qa_allowlist ----
  `CREATE TABLE IF NOT EXISTS qa_allowlist (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     pattern     TEXT NOT NULL,
     is_regex    INTEGER NOT NULL DEFAULT 0,
     created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     created_by  TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_qa_allowlist_pattern ON qa_allowlist(pattern)`,

  // ---- qa_log ----
  `CREATE TABLE IF NOT EXISTS qa_log (
     id            INTEGER PRIMARY KEY AUTOINCREMENT,
     question      TEXT NOT NULL,
     answer        TEXT,
     source_messages TEXT,
     fts_query     TEXT,
     match_count   INTEGER,
     answered_by   TEXT NOT NULL DEFAULT 'llm',
     chat_jid      TEXT,
     sender_jid    TEXT,
     ts            INTEGER NOT NULL,
     created_at    INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (chat_jid)  REFERENCES chats(jid),
     FOREIGN KEY (sender_jid) REFERENCES contacts(jid)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_qa_log_ts        ON qa_log(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_qa_log_sender    ON qa_log(sender_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_qa_log_answered  ON qa_log(answered_by)`,

  // ---- auto_reply_log ----
  `CREATE TABLE IF NOT EXISTS auto_reply_log (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     trigger_message_id INTEGER,
     chat_jid        TEXT NOT NULL,
     sender_jid      TEXT,
     mode            TEXT NOT NULL,
     reason          TEXT,
     reply_text      TEXT,
     sent            INTEGER NOT NULL DEFAULT 0,
     sent_at         INTEGER,
     created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (trigger_message_id) REFERENCES messages(id),
     FOREIGN KEY (chat_jid)          REFERENCES chats(jid),
     FOREIGN KEY (sender_jid)        REFERENCES contacts(jid)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_auto_reply_log_chat    ON auto_reply_log(chat_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_auto_reply_log_created ON auto_reply_log(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_auto_reply_log_mode    ON auto_reply_log(mode)`,

  // ---- meeting_requests ----
  `CREATE TABLE IF NOT EXISTS meeting_requests (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     title          TEXT NOT NULL,
     requested_by   TEXT NOT NULL,
     chat_jid       TEXT,
     when_text      TEXT,
     due_date       TEXT,
     start_at       INTEGER,
     end_at         INTEGER,
     duration_min   INTEGER,
     timezone       TEXT NOT NULL DEFAULT 'Asia/Kolkata',
     status         TEXT NOT NULL DEFAULT 'proposed',
     calendar_event_id TEXT,
     provider       TEXT NOT NULL DEFAULT 'none',
     notes          TEXT,
     created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     updated_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (requested_by) REFERENCES contacts(jid),
     FOREIGN KEY (chat_jid)     REFERENCES chats(jid)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_meeting_requests_status     ON meeting_requests(status)`,
  `CREATE INDEX IF NOT EXISTS idx_meeting_requests_start      ON meeting_requests(start_at)`,
  `CREATE INDEX IF NOT EXISTS idx_meeting_requests_requester  ON meeting_requests(requested_by)`,

  // ---- approvals ----
  `CREATE TABLE IF NOT EXISTS approvals (
     id              INTEGER PRIMARY KEY AUTOINCREMENT,
     short_code      TEXT NOT NULL UNIQUE,
     title           TEXT NOT NULL,
     description     TEXT,
     requested_by    TEXT NOT NULL,
     chat_jid        TEXT,
     meeting_request_id INTEGER,
     status          TEXT NOT NULL DEFAULT 'pending',
     decision_by     TEXT,
     decision_at     INTEGER,
     decision_note   TEXT,
     expires_at      INTEGER NOT NULL,
     created_at      INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (requested_by)     REFERENCES contacts(jid),
     FOREIGN KEY (chat_jid)         REFERENCES chats(jid),
     FOREIGN KEY (meeting_request_id) REFERENCES meeting_requests(id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_code     ON approvals(short_code)`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_status   ON approvals(status)`,
  `CREATE INDEX IF NOT EXISTS idx_approvals_expires  ON approvals(expires_at)`,

  // ---- tasks ----
  `CREATE TABLE IF NOT EXISTS tasks (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     title          TEXT NOT NULL,
     description    TEXT,
     assigned_to    TEXT,
     created_by     TEXT,
     chat_jid       TEXT,
     due_date       TEXT,
     priority       TEXT NOT NULL DEFAULT 'medium',
     status         TEXT NOT NULL DEFAULT 'open',
     source_message_id INTEGER,
     created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     updated_at     INTEGER NOT NULL DEFAULT (strftime('%s','now')),
     FOREIGN KEY (assigned_to)     REFERENCES contacts(jid),
     FOREIGN KEY (created_by)      REFERENCES contacts(jid),
     FOREIGN KEY (chat_jid)        REFERENCES chats(jid),
     FOREIGN KEY (source_message_id) REFERENCES messages(id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status    ON tasks(status)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_assigned  ON tasks(assigned_to)`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_due_date  ON tasks(due_date)`,

  // ---- jobs_log ----
  `CREATE TABLE IF NOT EXISTS jobs_log (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     job_name     TEXT NOT NULL,
     status       TEXT NOT NULL,
     started_at   INTEGER NOT NULL,
     completed_at INTEGER,
     duration_ms  INTEGER,
     detail       TEXT,
     error        TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_log_name    ON jobs_log(job_name)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_log_started ON jobs_log(started_at)`
];

/* ------------------------------------------------------------------ */
/*  Database connection                                               */
/* ------------------------------------------------------------------ */

export function openDb({ clearStaleLock = false } = {}) {
  if (db) return db;
  ensureDirs();
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const lockDir = `${DB_PATH}.lock`;

  const init = () => {
    db = new Database(DB_PATH);
    try { db.exec('PRAGMA busy_timeout = 5000;'); } catch { /* not fatal */ }
    try { db.exec('PRAGMA journal_mode = WAL;'); } catch { /* not fatal */ }
    try { db.exec('PRAGMA foreign_keys = OFF;'); } catch { /* not fatal */ }
    for (const stmt of SCHEMA) db.exec(stmt);
  };

  try {
    init();
  } catch (err) {
    if (clearStaleLock && /database is locked/i.test(err?.message || '') && fs.existsSync(lockDir)) {
      try { db?.close(); } catch { /* ignore */ }
      db = null;
      fs.rmSync(lockDir, { recursive: true, force: true });
      init();
    } else {
      throw err;
    }
  }
  // Ensure managed and Google Drive sync columns exist on pre-existing databases
  try {
    const chatCols = db.all('PRAGMA table_info(chats)').map((c) => c.name);
    if (!chatCols.includes('managed')) db.exec('ALTER TABLE chats ADD COLUMN managed INTEGER NOT NULL DEFAULT 0');
    if (!chatCols.includes('drive_folder_id')) db.exec('ALTER TABLE chats ADD COLUMN drive_folder_id TEXT');
    if (!chatCols.includes('drive_chat_file_id')) db.exec('ALTER TABLE chats ADD COLUMN drive_chat_file_id TEXT');
    if (!chatCols.includes('drive_synced_at')) db.exec('ALTER TABLE chats ADD COLUMN drive_synced_at INTEGER');

    const mediaCols = db.all('PRAGMA table_info(media)').map((c) => c.name);
    if (!mediaCols.includes('drive_file_id')) db.exec('ALTER TABLE media ADD COLUMN drive_file_id TEXT');
    if (!mediaCols.includes('drive_url')) db.exec('ALTER TABLE media ADD COLUMN drive_url TEXT');
    if (!mediaCols.includes('drive_synced_at')) db.exec('ALTER TABLE media ADD COLUMN drive_synced_at INTEGER');
  } catch { /* not fatal */ }
  // Record migration version
  try {
    const row = db.get('SELECT MAX(version) AS v FROM schema_migrations');
    const current = row?.v ?? 0;
    if (current < 1) {
      db.run('INSERT INTO schema_migrations (version, applied_at) VALUES (1, strftime(\'%s\',\'now\'))');
    }
  } catch { /* not fatal */ }
  return db;
}

export function closeDb() {
  if (db) { db.close(); db = null; }
}

/* ------------------------------------------------------------------ */
/*  Chats                                                             */
/* ------------------------------------------------------------------ */

export function upsertChat({ jid, name = null, is_group = 0, managed = null, source = 'baileys', metadata = null, incrementCount = false }) {
  const d = openDb();
  const now = Date.now();
  const existing = d.get('SELECT jid FROM chats WHERE jid = ?', [jid]);
  if (existing) {
    d.run(
      `UPDATE chats
       SET name = COALESCE(?, name),
           managed = COALESCE(?, managed),
           last_seen_at = ?,
           message_count = message_count + ?,
           updated_at = ?
       WHERE jid = ?`,
      [name, managed === null ? null : (managed ? 1 : 0), now, incrementCount ? 1 : 0, now, jid]
    );
  } else {
    d.run(
      `INSERT INTO chats (jid, name, is_group, managed, source, first_seen_at, last_seen_at, message_count, metadata, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [jid, name, is_group, managed ? 1 : 0, source, now, now, incrementCount ? 1 : 0, metadata, now, now]
    );
  }
  return d.get('SELECT * FROM chats WHERE jid = ?', [jid]);
}

export function getChat(jid) {
  return openDb().get('SELECT * FROM chats WHERE jid = ?', [jid]);
}

export function setChatManaged(jid, managed) {
  const d = openDb();
  const res = d.run(
    `UPDATE chats SET managed = ?, updated_at = strftime('%s','now') WHERE jid = ?`,
    [managed ? 1 : 0, jid]
  );
  return res.changes > 0;
}

export function listManagedChats() {
  return openDb().all('SELECT * FROM chats WHERE managed = 1 ORDER BY COALESCE(name, jid)');
}

export function listChats(limit = 50) {
  return openDb().all(
    `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_jid = c.jid) AS stored_message_count
     FROM chats c
     ORDER BY c.managed DESC, c.last_seen_at DESC LIMIT ?`,
    [limit]
  );
}

/* ------------------------------------------------------------------ */
/*  Contacts                                                          */
/* ------------------------------------------------------------------ */

export function upsertContact({ jid, name = null, phone = null, is_saved = 0, is_business = 0, is_vip = 0, is_blocked = 0, classification = 'unknown', metadata = null }) {
  const d = openDb();
  const now = Date.now();
  const existing = d.get('SELECT jid FROM contacts WHERE jid = ?', [jid]);
  if (existing) {
    d.run(
      `UPDATE contacts SET name = COALESCE(?, name), phone = COALESCE(?, phone), is_saved = ?, is_business = ?, is_vip = ?, is_blocked = ?, classification = ?, metadata = COALESCE(?, metadata), last_seen_at = ?, updated_at = ? WHERE jid = ?`,
      [name, phone, is_saved, is_business, is_vip, is_blocked, classification, metadata, now, now, jid]
    );
  } else {
    d.run(
      `INSERT INTO contacts (jid, name, phone, is_saved, is_business, is_vip, is_blocked, classification, metadata, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [jid, name, phone, is_saved, is_business, is_vip, is_blocked, classification, metadata, now, now, now, now]
    );
  }
  return d.get('SELECT * FROM contacts WHERE jid = ?', [jid]);
}

export function getContact(jid) {
  if (!jid) return null;
  return openDb().get('SELECT * FROM contacts WHERE jid = ?', [jid]);
}

export function getContactClassification(jid) {
  if (!jid) return 'unknown';
  const row = openDb().get('SELECT classification FROM contacts WHERE jid = ?', [jid]);
  return row?.classification ?? 'unknown';
}

export function ensureContact(jid, name = null, phone = null, is_saved = 0, is_business = 0) {
  let contact = dbGetContact(jid);
  if (!contact) {
    dbUpsertContact({ jid, name, phone, is_saved, is_business, is_vip: 0, is_blocked: 0, classification: 'unknown', metadata: null });
    contact = dbGetContact(jid);
  }
  return contact;
}

function dbGetContact(jid) {
  return openDb().get('SELECT * FROM contacts WHERE jid = ?', [jid]);
}

function dbUpsertContact({ jid, name = null, phone = null, is_saved = 0, is_business = 0, is_vip = 0, is_blocked = 0, classification = 'unknown', metadata = null }) {
  const d = openDb();
  const now = Date.now();
  const existing = d.get('SELECT jid FROM contacts WHERE jid = ?', [jid]);
  if (existing) {
    d.run(
      `UPDATE contacts SET name = COALESCE(?, name), phone = COALESCE(?, phone), is_saved = ?, is_business = ?, is_vip = ?, is_blocked = ?, classification = ?, metadata = COALESCE(?, metadata), last_seen_at = ?, updated_at = ? WHERE jid = ?`,
      [name, phone, is_saved, is_business, is_vip, is_blocked, classification, metadata, now, now, jid]
    );
  } else {
    d.run(
      `INSERT INTO contacts (jid, name, phone, is_saved, is_business, is_vip, is_blocked, classification, metadata, first_seen_at, last_seen_at, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [jid, name, phone, is_saved, is_business, is_vip, is_blocked, classification, metadata, now, now, now, now]
    );
  }
  return d.get('SELECT * FROM contacts WHERE jid = ?', [jid]);
}

export function listContacts({ classification = null, limit = 100 } = {}) {
  const d = openDb();
  if (classification) {
    return d.all('SELECT * FROM contacts WHERE classification = ? ORDER BY last_seen_at DESC LIMIT ?', [classification, limit]);
  }
  return d.all('SELECT * FROM contacts ORDER BY last_seen_at DESC LIMIT ?', [limit]);
}

/* ------------------------------------------------------------------ */
/*  Messages                                                          */
/* ------------------------------------------------------------------ */

export function saveMessage(m) {
  const d = openDb();
  const chatJid = m.groupJid ?? (m.senderJid ?? 'unknown');
  const senderJid = m.senderJid ?? chatJid;
  const ts = m.ts ?? Date.now();
  const text = m.text ?? '';
  const kind = m.kind ?? 'text';
  const fromMe = m.fromMe ? 1 : 0;
  const mentioned = m.mentioned ? JSON.stringify(m.mentioned) : null;
  const forwarded = m.forwarded ? 1 : 0;

  // Dedup by wa_message_id — but allow upgrading an empty/encrypted placeholder or attaching newly downloaded media
  if (m.waId) {
    const existing = d.get('SELECT id, text, kind FROM messages WHERE wa_message_id = ?', [m.waId]);
    if (existing) {
      const wasPlaceholder =
        existing.kind === 'unknown' ||
        existing.kind === 'secretEncryptedMessage' ||
        (!existing.text && (text || m.mediaFilePath));
      if (wasPlaceholder && (text || m.mediaFilePath || (kind !== 'unknown' && kind !== 'secretEncryptedMessage'))) {
        d.run(
          `UPDATE messages
           SET text = CASE WHEN COALESCE(text, '') = '' THEN ? ELSE text END,
               kind = ?,
               sender_name = COALESCE(?, sender_name)
           WHERE id = ?`,
          [text, kind, m.senderName ?? null, existing.id]
        );
      }
      if (m.mediaFilePath && fs.existsSync(m.mediaFilePath)) {
        const hasMediaRow = d.get('SELECT id FROM media WHERE message_id = ?', [existing.id]);
        if (!hasMediaRow) {
          saveMedia({
            messageId: existing.id,
            chatJid,
            mimeType: m.mediaMimeType ?? 'application/octet-stream',
            fileName: m.mediaFileName ?? 'media',
            filePath: m.mediaFilePath,
            fileSize: m.mediaFileSize ?? 0,
            caption: m.text ?? null,
            width: m.mediaWidth ?? null,
            height: m.mediaHeight ?? null,
            duration: m.mediaDuration ?? null
          });
        }
      }
      if (wasPlaceholder) return { id: existing.id, isDuplicate: false, updatedPlaceholder: true };
      return { id: existing.id, isDuplicate: true };
    }
  }

  const res = d.run(
    `INSERT INTO messages
       (wa_message_id, chat_jid, sender_jid, sender_name, text, kind, from_me, mentioned, forwarded, ts)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [m.waId ?? null, chatJid, senderJid, m.senderName ?? null, text, kind, fromMe, mentioned, forwarded, ts]
  );

  // Ensure chat/contact rows exist and increment stored count once
  upsertChat({ jid: chatJid, name: m.groupName ?? null, is_group: m.isGroup ? 1 : 0, incrementCount: true });
  upsertContact({ jid: senderJid, name: m.senderName ?? null });

  const messageId = res.lastInsertRowid;

  // Save media info if present
  if (m.mediaFilePath && fs.existsSync(m.mediaFilePath)) {
    saveMedia({
      messageId,
      chatJid,
      mimeType: m.mediaMimeType ?? 'application/octet-stream',
      fileName: m.mediaFileName ?? 'media',
      filePath: m.mediaFilePath,
      fileSize: m.mediaFileSize ?? 0,
      caption: m.text ?? null,
      width: m.mediaWidth ?? null,
      height: m.mediaHeight ?? null,
      duration: m.mediaDuration ?? null
    });
  }

  return { id: messageId, isDuplicate: false };
}

export function getMessage(id) {
  return openDb().get('SELECT * FROM messages WHERE id = ?', [id]);
}

export function searchMessages(question, limit = 25, allowedChatJids = null) {
  const d = openDb();
  const tokens = String(question || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1);
  if (!tokens.length) return [];
  if (Array.isArray(allowedChatJids) && allowedChatJids.length === 0) return [];

  const chatFilter = Array.isArray(allowedChatJids)
    ? ` AND m.chat_jid IN (${allowedChatJids.map(() => '?').join(',')})`
    : '';
  const chatParams = Array.isArray(allowedChatJids) ? allowedChatJids : [];

  // Use FTS5 if available, fallback to LIKE
  let rows;
  try {
    const q = tokens.map((t) => `"${t}"*`).join(' OR ');
    // FTS5 MATCH requires the table name (not alias) in some builds
    rows = d.all(
      `SELECT m.*, c.name AS group_name FROM messages_fts
       JOIN messages m ON m.id = messages_fts.id
       LEFT JOIN chats c ON c.jid = m.chat_jid
       WHERE messages_fts MATCH '${q.replace(/'/g, "''")}'${chatFilter}
       ORDER BY m.ts DESC LIMIT ${Number(limit)}`,
      chatParams
    );
  } catch {
    const like = `%${tokens.join('%')}%`;
    rows = d.all(
      `SELECT m.*, c.name AS group_name FROM messages m
       LEFT JOIN chats c ON c.jid = m.chat_jid
       WHERE LOWER(m.text) LIKE LOWER(?)${chatFilter} ORDER BY m.ts DESC LIMIT ?`,
      [like, ...chatParams, limit]
    );
  }
  return rows.map((r) => ({ ...r, rank: 0 }));
}

export function recentMessages(chatJid, limit = 20) {
  return openDb().all(
    `SELECT m.*, c.name AS group_name FROM messages m
     LEFT JOIN chats c ON c.jid = m.chat_jid
     WHERE m.chat_jid = ? ORDER BY m.ts DESC LIMIT ?`,
    [chatJid, limit]
  ).reverse();
}

export function recentAcrossGroups(limit = 20, allowedChatJids = null) {
  if (Array.isArray(allowedChatJids) && allowedChatJids.length === 0) return [];
  const chatFilter = Array.isArray(allowedChatJids)
    ? ` WHERE m.chat_jid IN (${allowedChatJids.map(() => '?').join(',')})`
    : '';
  const params = Array.isArray(allowedChatJids) ? [...allowedChatJids, limit] : [limit];
  return openDb().all(
    `SELECT m.*, c.name AS group_name FROM messages m
     LEFT JOIN chats c ON c.jid = m.chat_jid${chatFilter}
     ORDER BY m.ts DESC LIMIT ?`,
    params
  ).reverse();
}

export function markExtracted(messageId) {
  if (!messageId) return;
  // No events_done column in new schema; keep function as no-op for compatibility
  // Extraction state is tracked implicitly via meeting_requests / tasks rows
}

/* ------------------------------------------------------------------ */
/*  Events / Meeting requests (replaces old events table)             */
/* ------------------------------------------------------------------ */

export function saveMeetingRequest(e) {
  const d = openDb();
  const now = Date.now();
  const res = d.run(
    `INSERT INTO meeting_requests
       (title, requested_by, chat_jid, when_text, due_date, start_at, end_at, duration_min, timezone, status, provider, notes)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [e.title, e.requestedBy, e.chatJid, e.whenText ?? null, e.dueDate ?? null,
     e.startAt ?? null, e.endAt ?? null, e.durationMin ?? null,
     e.timezone ?? 'Asia/Kolkata', e.status ?? 'proposed', e.provider ?? 'none', e.notes ?? null]
  );
  return res.lastInsertRowid;
}

export function listMeetingRequests({ limit = 50, status = null, requestedBy = null } = {}) {
  const d = openDb();
  let sql = 'SELECT * FROM meeting_requests';
  const params = [];
  const wheres = [];
  if (status) { wheres.push('status = ?'); params.push(status); }
  if (requestedBy) { wheres.push('requested_by = ?'); params.push(requestedBy); }
  if (wheres.length) sql += ' WHERE ' + wheres.join(' AND ');
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return d.all(sql, params);
}

/* Backwards-compatible event API (maps to meeting_requests) */

export function saveEvent(e) {
  const d = openDb();
  const now = Date.now();
  const res = d.run(
    `INSERT INTO meeting_requests
       (title, requested_by, chat_jid, when_text, due_date, start_at, end_at, duration_min, timezone, status, provider, notes)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [e.title ?? '(no title)', e.senderName ?? 'unknown', e.groupJid ?? null,
     e.whenText ?? null, e.dueDate ?? null, e.startAt ?? null, e.endAt ?? null,
     e.durationMin ?? null, e.timezone ?? 'Asia/Kolkata', e.status ?? 'proposed',
     e.provider ?? 'none', JSON.stringify({ kind: e.kind, amount: e.amount, who: e.who, confidence: e.confidence })]
  );
  return res.lastInsertRowid;
}

export function listEvents({ limit = 50, kind = null } = {}) {
  const d = openDb();
  let sql = 'SELECT * FROM meeting_requests';
  const params = [];
  if (kind) {
    // Filter by kind stored in notes JSON
    sql += ' WHERE notes LIKE ?';
    params.push(`%"kind":"${kind}"%`);
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return d.all(sql, params).map((r) => ({
    ...r,
    kind: (() => { try { return JSON.parse(r.notes || '{}').kind; } catch { return null; } })(),
    amount: (() => { try { return JSON.parse(r.notes || '{}').amount; } catch { return null; } })(),
    whenText: r.when_text,
    dueDate: r.due_date,
    durationMin: r.duration_min,
    calendarEventId: r.calendar_event_id,
    startAt: r.start_at,
    endAt: r.end_at,
    meetingRequestId: r.id
  }));
}

/* ------------------------------------------------------------------ */
/*  Q&A                                                               */
/* ------------------------------------------------------------------ */

export function saveQaLog({ question, answer, sourceMessages, ftsQuery, matchCount, answeredBy, chatJid, senderJid, ts }) {
  const d = openDb();
  const res = d.run(
    `INSERT INTO qa_log (question, answer, source_messages, fts_query, match_count, answered_by, chat_jid, sender_jid, ts)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    [question, answer ?? null, sourceMessages ? JSON.stringify(sourceMessages) : null,
     ftsQuery ?? null, matchCount ?? null, answeredBy ?? 'llm', chatJid ?? null, senderJid ?? null, ts ?? Date.now()]
  );
  return res.lastInsertRowid;
}

export function listQaLog({ limit = 50, chatJid = null } = {}) {
  const d = openDb();
  if (chatJid) {
    return d.all('SELECT * FROM qa_log WHERE chat_jid = ? ORDER BY ts DESC LIMIT ?', [chatJid, limit]);
  }
  return d.all('SELECT * FROM qa_log ORDER BY ts DESC LIMIT ?', [limit]);
}

/* ------------------------------------------------------------------ */
/*  Auto reply log                                                    */
/* ------------------------------------------------------------------ */

export function saveAutoReplyLog({ triggerMessageId, chatJid, senderJid, mode, reason, replyText, sent = 0, sentAt = null }) {
  const d = openDb();
  const resolvedSentAt = sent ? (sentAt ?? Date.now()) : sentAt;
  const res = d.run(
    `INSERT INTO auto_reply_log (trigger_message_id, chat_jid, sender_jid, mode, reason, reply_text, sent, sent_at)
     VALUES (?,?,?,?,?,?,?,?)`,
    [triggerMessageId ?? null, chatJid, senderJid ?? null, mode, reason ?? null, replyText ?? null, sent, resolvedSentAt]
  );
  return res.lastInsertRowid;
}

export function lastReplyAt(chatJid) {
  const row = openDb().get('SELECT MAX(sent_at) AS t FROM auto_reply_log WHERE chat_jid = ? AND sent = 1', [chatJid]);
  return row?.t ?? null;
}

export function repliesSince(chatJid, since) {
  const row = openDb().get(
    'SELECT COUNT(*) AS c FROM auto_reply_log WHERE chat_jid = ? AND sent = 1 AND sent_at >= ?',
    [chatJid, since]
  );
  return row?.c ?? 0;
}

/* ------------------------------------------------------------------ */
/*  Approvals                                                         */
/* ------------------------------------------------------------------ */

export function createApproval({ shortCode, title, description, requestedBy, chatJid, meetingRequestId, expiresAt }) {
  const d = openDb();
  const res = d.run(
    `INSERT INTO approvals (short_code, title, description, requested_by, chat_jid, meeting_request_id, status, expires_at)
     VALUES (?,?,?,?,?,?,'pending',?)`,
    [shortCode, title, description ?? null, requestedBy, chatJid ?? null, meetingRequestId ?? null, expiresAt]
  );
  return res.lastInsertRowid;
}

export function getApproval(shortCode) {
  return openDb().get('SELECT * FROM approvals WHERE short_code = ?', [shortCode]);
}

export function decideApproval(shortCode, decisionBy, status, note = null) {
  const d = openDb();
  const now = Date.now();
  const res = d.run(
    `UPDATE approvals SET status = ?, decision_by = ?, decision_at = ?, decision_note = ? WHERE short_code = ?`,
    [status, decisionBy, now, note, shortCode]
  );
  return res.changes > 0;
}

export function listPendingApprovals() {
  const now = Date.now();
  return openDb().all(
    'SELECT * FROM approvals WHERE status = ? AND expires_at > ? ORDER BY created_at ASC',
    ['pending', now]
  );
}

export function expireApprovals() {
  const now = Date.now();
  const d = openDb();
  const res = d.run(
    `UPDATE approvals SET status = 'expired' WHERE status = ? AND expires_at <= ?`,
    ['pending', now]
  );
  return res.changes;
}

/* ------------------------------------------------------------------ */
/*  Tasks                                                             */
/* ------------------------------------------------------------------ */

export function createTask({ title, description, assignedTo, createdBy, chatJid, dueDate, priority = 'medium', sourceMessageId = null }) {
  const d = openDb();
  const now = Date.now();
  const res = d.run(
    `INSERT INTO tasks (title, description, assigned_to, created_by, chat_jid, due_date, priority, status, source_message_id)
     VALUES (?,?,?,?,?,?,?,'open',?)`,
    [title, description ?? null, assignedTo ?? null, createdBy ?? null, chatJid ?? null,
     dueDate ?? null, priority, sourceMessageId]
  );
  return res.lastInsertRowid;
}

export function listTasks({ status = null, assignedTo = null, limit = 50 } = {}) {
  const d = openDb();
  let sql = 'SELECT * FROM tasks';
  const params = [];
  const wheres = [];
  if (status) { wheres.push('status = ?'); params.push(status); }
  if (assignedTo) { wheres.push('assigned_to = ?'); params.push(assignedTo); }
  if (wheres.length) sql += ' WHERE ' + wheres.join(' AND ');
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return d.all(sql, params);
}

export function saveMedia({ messageId, chatJid, mimeType, fileName, filePath, fileSize, caption = null, width = null, height = null, duration = null, downloaded = 1 }) {
  const d = openDb();
  const res = d.run(
    `INSERT INTO media
       (message_id, chat_jid, mime_type, file_name, file_path, file_size, caption, width, height, duration, downloaded, downloaded_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      messageId,
      chatJid,
      mimeType ?? 'application/octet-stream',
      fileName ?? 'media',
      filePath,
      fileSize ?? 0,
      caption ?? null,
      width ?? null,
      height ?? null,
      duration ?? null,
      downloaded ?? 1,
      Date.now()
    ]
  );
  return res.lastInsertRowid;
}

export function listMedia({ chatJid = null, allowedChatJids = null, limit = 50 } = {}) {
  const d = openDb();
  if (chatJid) {
    return d.all(
      `SELECT md.*, c.name AS group_name, msg.sender_name
       FROM media md
       LEFT JOIN chats c ON c.jid = md.chat_jid
       LEFT JOIN messages msg ON msg.id = md.message_id
       WHERE md.chat_jid = ? ORDER BY md.created_at DESC LIMIT ?`,
      [chatJid, limit]
    );
  }
  if (Array.isArray(allowedChatJids)) {
    if (allowedChatJids.length === 0) return [];
    return d.all(
      `SELECT md.*, c.name AS group_name, msg.sender_name
       FROM media md
       LEFT JOIN chats c ON c.jid = md.chat_jid
       LEFT JOIN messages msg ON msg.id = md.message_id
       WHERE md.chat_jid IN (${allowedChatJids.map(() => '?').join(',')})
       ORDER BY md.created_at DESC LIMIT ?`,
      [...allowedChatJids, limit]
    );
  }
  return d.all(
    `SELECT md.*, c.name AS group_name, msg.sender_name
     FROM media md
     LEFT JOIN chats c ON c.jid = md.chat_jid
     LEFT JOIN messages msg ON msg.id = md.message_id
     ORDER BY md.created_at DESC LIMIT ?`,
    [limit]
  );
}

const MEDIA_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which',
  'who', 'how', 'why', 'are', 'was', 'were', 'has', 'have', 'had', 'not', 'but', 'can',
  'will', 'about', 'into', 'your', 'our', 'all', 'any', 'update', 'status', 'project',
  'details', 'detail', 'info', 'tell', 'give', 'show', 'list', 'please', 'hai', 'kya', 'kab'
]);

export function searchMedia(question, limit = 10, allowedChatJids = null) {
  const d = openDb();
  const tokens = String(question || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !MEDIA_STOPWORDS.has(t));
  if (!tokens.length) return [];
  if (Array.isArray(allowedChatJids) && allowedChatJids.length === 0) return [];
  const clauses = tokens.map(() => '(LOWER(COALESCE(md.file_name, \'\')) LIKE ? OR LOWER(COALESCE(md.caption, \'\')) LIKE ?)');
  const params = [];
  for (const t of tokens) {
    const p = `%${t}%`;
    params.push(p, p);
  }
  const chatFilter = Array.isArray(allowedChatJids)
    ? ` AND md.chat_jid IN (${allowedChatJids.map(() => '?').join(',')})`
    : '';
  if (Array.isArray(allowedChatJids)) params.push(...allowedChatJids);
  params.push(limit);
  return d.all(
    `SELECT md.*, c.name AS group_name, msg.sender_name
     FROM media md
     LEFT JOIN chats c ON c.jid = md.chat_jid
     LEFT JOIN messages msg ON msg.id = md.message_id
     WHERE (${clauses.join(' OR ')})${chatFilter}
     ORDER BY md.created_at DESC LIMIT ?`,
    params
  );
}

export function getMediaById(mediaId) {
  return openDb().get('SELECT * FROM media WHERE id = ?', [mediaId]);
}

export function setMediaDriveSync(mediaId, { driveFileId, driveUrl, syncedAt = Date.now() }) {
  const res = openDb().run(
    `UPDATE media SET drive_file_id = ?, drive_url = ?, drive_synced_at = ? WHERE id = ?`,
    [driveFileId, driveUrl ?? null, syncedAt, mediaId]
  );
  return res.changes > 0;
}

export function setChatDriveSync(jid, { folderId, chatFileId, syncedAt = Date.now() }) {
  const res = openDb().run(
    `UPDATE chats SET drive_folder_id = COALESCE(?, drive_folder_id), drive_chat_file_id = COALESCE(?, drive_chat_file_id), drive_synced_at = ? WHERE jid = ?`,
    [folderId ?? null, chatFileId ?? null, syncedAt, jid]
  );
  return res.changes > 0;
}

export function listUnsyncedMedia(limit = 50) {
  return openDb().all(
    `SELECT md.*, c.name AS group_name
     FROM media md
     LEFT JOIN chats c ON c.jid = md.chat_jid
     WHERE md.drive_file_id IS NULL AND md.file_path IS NOT NULL
     ORDER BY md.created_at ASC LIMIT ?`,
    [limit]
  );
}

export function listChatMessagesForExport(chatJid) {
  return openDb().all(
    `SELECT m.*, md.file_name AS media_file_name, md.mime_type AS media_mime_type, md.drive_url AS media_drive_url
     FROM messages m
     LEFT JOIN media md ON md.message_id = m.id
     WHERE m.chat_jid = ?
     ORDER BY m.ts ASC`,
    [chatJid]
  );
}

/* ------------------------------------------------------------------ */
/*  Jobs log                                                          */
/* ------------------------------------------------------------------ */

export function logJob({ jobName, status, startedAt, completedAt = null, durationMs = null, detail = null, error = null }) {
  const d = openDb();
  const res = d.run(
    `INSERT INTO jobs_log (job_name, status, started_at, completed_at, duration_ms, detail, error)
     VALUES (?,?,?,?,?,?,?)`,
    [jobName, status, startedAt ?? Date.now(), completedAt, durationMs,
     detail ? JSON.stringify(detail) : null, error ?? null]
  );
  return res.lastInsertRowid;
}

export function listJobsLog({ jobName = null, limit = 50 } = {}) {
  const d = openDb();
  if (jobName) {
    return d.all('SELECT * FROM jobs_log WHERE job_name = ? ORDER BY started_at DESC LIMIT ?', [jobName, limit]);
  }
  return d.all('SELECT * FROM jobs_log ORDER BY started_at DESC LIMIT ?', [limit]);
}

/* ------------------------------------------------------------------ */
/*  Stats                                                             */
/* ------------------------------------------------------------------ */

export function stats() {
  const d = openDb();
  const one = (sql) => d.get(sql)?.c ?? 0;
  return {
    messages: one('SELECT COUNT(*) AS c FROM messages'),
    chats: one('SELECT COUNT(*) AS c FROM chats'),
    contacts: one('SELECT COUNT(*) AS c FROM contacts'),
    events: one('SELECT COUNT(*) AS c FROM meeting_requests'),
    qa: one('SELECT COUNT(*) AS c FROM qa_log'),
    auto_replies: one('SELECT COUNT(*) AS c FROM auto_reply_log'),
    approvals: one('SELECT COUNT(*) AS c FROM approvals'),
    tasks: one('SELECT COUNT(*) AS c FROM tasks'),
    jobs: one('SELECT COUNT(*) AS c FROM jobs_log')
  };
}
