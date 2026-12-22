import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { config, DATA_DIR, updateEnvSettings } from './config.js';
import * as db from './db.js';
import { handleAskDetailed } from './pipeline.js';

function isConfigMatch(chat, allowedGroups) {
  if (!Array.isArray(allowedGroups) || allowedGroups.length === 0) return false;
  if (allowedGroups.includes('all') || allowedGroups.includes('*')) return true;
  const isGroup = chat.is_group === 1;
  return allowedGroups.some((entry) => {
    const e = String(entry || '').trim();
    if (!e) return false;
    if (e === chat.jid) return true;
    if (chat.name && e.toLowerCase() === String(chat.name).toLowerCase()) return true;
    if (!isGroup) {
      const entryDigits = e.replace(/[^0-9]/g, '');
      const jidDigits = String(chat.jid || '').replace(/@.*$/, '').replace(/[^0-9]/g, '');
      if (entryDigits.length >= 7 && entryDigits === jidDigits) return true;
    }
    return false;
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function checkAuth(req, url, token) {
  if (!token) return true;
  const header = req.headers.authorization || '';
  if (header === `Bearer ${token}`) return true;
  if (req.headers['x-dashboard-token'] === token) return true;
  if (url.searchParams.get('token') === token) return true;
  return false;
}

export function createDashboardServer({
  ctx,
  getState = () => ({ state: 'offline', detail: 'Dashboard standalone' }),
  getOwnerState = () => null
}) {
  const activeConfig = ctx?.config || config;
  const token = activeConfig.dashboard?.token || '';

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(DASHBOARD_HTML);
        return;
      }

      if (pathname.startsWith('/api/') && !checkAuth(req, url, token)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      // ---- GET /api/status ----
      if (pathname === '/api/status' && req.method === 'GET') {
        const wa = getState();
        const ownerWa = getOwnerState();
        const stats = db.stats();
        const chats = db.listChats(200);
        const allowedGroups = activeConfig.allowed_groups ?? [];
        const authorizedCount = chats.filter((c) => c.managed === 1 || isConfigMatch(c, allowedGroups)).length;
        const mediaCount = db.listMedia({ limit: 500 }).length;
        sendJson(res, 200, {
          whatsapp: wa,
          ownerWhatsapp: ownerWa,
          mode: activeConfig.mode || 'log',
          ownerNumberConfigured: Boolean(activeConfig.owner_number),
          drive: ctx?.driveSync?.status ? ctx.driveSync.status() : null,
          llm: {
            model: activeConfig.llm?.model || 'unknown',
            hasApiKey: Boolean(activeConfig.llm?.apiKey)
          },
          stats: {
            ...stats,
            authorized_chats: authorizedCount,
            media: mediaCount
          }
        });
        return;
      }

      // ---- GET /api/chats ----
      if (pathname === '/api/chats' && req.method === 'GET') {
        const allowedGroups = activeConfig.allowed_groups ?? [];
        const hasWildcard = allowedGroups.includes('all') || allowedGroups.includes('*');
        const msgCounts = new Map(
          db.openDb()
            .all('SELECT chat_jid, COUNT(*) AS c FROM messages GROUP BY chat_jid')
            .map((r) => [r.chat_jid, r.c])
        );
        const chats = db.listChats(200).map((c) => {
          const viaConfig = hasWildcard || isConfigMatch(c, allowedGroups);
          const managed = c.managed === 1;
          return {
            jid: c.jid,
            name: c.name || c.jid.replace(/@.*$/, ''),
            is_group: c.is_group === 1,
            managed,
            via_config: viaConfig,
            authorized: managed || viaConfig,
            message_count: msgCounts.get(c.jid) ?? 0,
            last_seen_at: c.last_seen_at
          };
        });
        sendJson(res, 200, { chats, hasWildcard });
        return;
      }

      // ---- POST /api/chats/access ----
      if (pathname === '/api/chats/access' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const managed = Boolean(body.managed);
        let jid = String(body.jid || '').trim();

        if (!jid && body.phone) {
          const digits = String(body.phone).replace(/[^0-9]/g, '');
          if (digits.length < 7) {
            sendJson(res, 400, { error: 'Enter a valid phone number with country code (at least 7 digits).' });
            return;
          }
          jid = `${digits}@s.whatsapp.net`;
        }

        if (!jid) {
          sendJson(res, 400, { error: 'Missing jid or phone.' });
          return;
        }

        const existing = db.getChat(jid);
        if (!existing) {
          db.upsertChat({
            jid,
            name: body.name ? String(body.name).trim() : null,
            is_group: jid.endsWith('@g.us') ? 1 : 0,
            managed: managed ? 1 : 0
          });
        } else {
          db.setChatManaged(jid, managed);
        }

        const updated = db.getChat(jid);
        sendJson(res, 200, { ok: true, chat: updated });
        return;
      }

      // ---- GET /api/chats/:jid/messages ----
      const chatMsgsMatch = pathname.match(/^\/api\/chats\/([^/]+)\/messages$/);
      if (chatMsgsMatch && req.method === 'GET') {
        const jid = decodeURIComponent(chatMsgsMatch[1]);
        const limit = Math.min(100, Number(url.searchParams.get('limit') || 50));
        const messages = db.recentMessages(jid, limit);
        sendJson(res, 200, { jid, messages });
        return;
      }

      // ---- GET / POST /api/settings ----
      if (pathname === '/api/settings' && req.method === 'GET') {
        sendJson(res, 200, {
          hasApiKey: Boolean(activeConfig.llm?.apiKey),
          llmBaseUrl: activeConfig.llm?.baseUrl || activeConfig.llm?.base_url || '',
          llmModel: activeConfig.llm?.model || '',
          botMode: activeConfig.mode || 'log',
          ownerNumber: activeConfig.owner_number || ''
        });
        return;
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        updateEnvSettings({
          llmApiKey: body.llmApiKey,
          llmBaseUrl: body.llmBaseUrl,
          llmModel: body.llmModel,
          botMode: body.botMode,
          ownerNumber: body.ownerNumber
        });
        sendJson(res, 200, {
          ok: true,
          hasApiKey: Boolean(activeConfig.llm?.apiKey),
          llmBaseUrl: activeConfig.llm?.baseUrl || '',
          llmModel: activeConfig.llm?.model || '',
          botMode: activeConfig.mode || 'log'
        });
        return;
      }

      // ---- GET /api/drive/auth-url ----
      if (pathname === '/api/drive/auth-url' && req.method === 'GET') {
        if (!ctx?.driveSync) {
          sendJson(res, 400, { error: 'Google Drive sync is not configured.' });
          return;
        }
        const redirectUri = `http://${req.headers.host || 'localhost:3200'}/oauth/google/callback`;
        const authUrl = ctx.driveSync.getAuthUrl(redirectUri);
        sendJson(res, 200, { url: authUrl, redirectUri });
        return;
      }

      // ---- GET /oauth/google/callback ----
      if (pathname === '/oauth/google/callback' && req.method === 'GET') {
        const errParam = url.searchParams.get('error');
        if (errParam) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<h3>Google Drive connection cancelled: ${errParam}</h3><p><a href="/">Back to Dashboard</a></p>`);
          return;
        }
        const code = url.searchParams.get('code');
        if (!code || !ctx?.driveSync) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h3>Missing OAuth code.</h3><p><a href="/">Back to Dashboard</a></p>');
          return;
        }
        const redirectUri = `http://${req.headers.host || 'localhost:3200'}/oauth/google/callback`;
        await ctx.driveSync.exchangeCode(code, redirectUri);
        ctx.driveSync.syncAll({ forceChats: true }).catch(() => {});
        res.writeHead(302, { Location: '/?drive=connected' });
        res.end();
        return;
      }

      // ---- POST /api/drive/sync ----
      if (pathname === '/api/drive/sync' && req.method === 'POST') {
        if (!ctx?.driveSync) {
          sendJson(res, 400, { error: 'Google Drive sync is not configured.' });
          return;
        }
        const result = await ctx.driveSync.syncAll({ forceChats: true });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      // ---- GET /api/qa ----
      if (pathname === '/api/qa' && req.method === 'GET') {
        const items = db.listQaLog({ limit: 30 }).reverse().map((row) => {
          let mediaIds = [];
          try {
            const parsed = JSON.parse(row.source_messages || 'null');
            if (parsed && Array.isArray(parsed.mediaIds)) mediaIds = parsed.mediaIds;
          } catch { /* ignore */ }
          const attachments = mediaIds
            .map((id) => db.getMediaById(id))
            .filter(Boolean)
            .map((md) => ({
              id: md.id,
              file_name: md.file_name,
              mime_type: md.mime_type || 'application/octet-stream',
              file_size: md.file_size || 0,
              drive_url: md.drive_url || null,
              url: `/api/media/${md.id}/download`
            }));
          return { ...row, attachments };
        });
        sendJson(res, 200, { items });
        return;
      }

      // ---- POST /api/ask ----
      if (pathname === '/api/ask' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const question = String(body.question || '').trim();
        if (!question) {
          sendJson(res, 400, { error: 'Please enter a question.' });
          return;
        }
        const { answer, attachments } = await handleAskDetailed({
          question,
          senderJid: 'dashboard@owner',
          senderName: 'Owner',
          chatJid: 'dashboard@owner',
          fromMe: true,
          isAuthorized: true,
          ctx
        });
        sendJson(res, 200, { question, answer, attachments, ts: Date.now() });
        return;
      }

      // ---- GET /api/media ----
      if (pathname === '/api/media' && req.method === 'GET') {
        const items = db.listMedia({ limit: 50 });
        sendJson(res, 200, { items });
        return;
      }

      // ---- GET /api/media/:id/download ----
      const mediaDownloadMatch = pathname.match(/^\/api\/media\/(\d+)\/download$/);
      if (mediaDownloadMatch && req.method === 'GET') {
        const mediaId = Number(mediaDownloadMatch[1]);
        const media = db.getMediaById(mediaId);
        if (!media || !media.file_path) {
          sendJson(res, 404, { error: 'Media record not found.' });
          return;
        }
        const resolved = path.resolve(media.file_path);
        const resolvedRoot = path.resolve(DATA_DIR);
        if (!resolved.startsWith(resolvedRoot + path.sep) && resolved !== resolvedRoot) {
          sendJson(res, 403, { error: 'Invalid media path.' });
          return;
        }
        if (!fs.existsSync(resolved)) {
          sendJson(res, 404, { error: 'File missing on disk.' });
          return;
        }
        const safeName = String(media.file_name || 'file').replace(/["\r\n]/g, '_');
        const asAttachment = url.searchParams.get('download') === '1';
        res.writeHead(200, {
          'Content-Type': media.mime_type || 'application/octet-stream',
          'Content-Disposition': `${asAttachment ? 'attachment' : 'inline'}; filename="${safeName}"`
        });
        fs.createReadStream(resolved).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Internal error' });
    }
  });

  return server;
}

if (process.argv[1] && process.argv[1].endsWith('dashboard.js')) {
  const { createLlm } = await import('./llm.js');
  db.openDb();
  const ctx = { llm: createLlm(), config, botJids: [], log: console.log };
  startDashboard({ ctx, getState: () => ({ state: 'offline', detail: 'Standalone dashboard mode (WhatsApp not running)' }) });
}

export function startDashboard({ ctx, getState, getOwnerState, host, port }) {
  const activeConfig = ctx?.config || config;
  const bindHost = host || activeConfig.dashboard?.host || '127.0.0.1';
  const bindPort = port ?? activeConfig.dashboard?.port ?? 3200;
  const server = createDashboardServer({ ctx, getState, getOwnerState });
  server.listen(bindPort, bindHost, () => {
    console.log(`Dashboard ready at http://${bindHost}:${bindPort}`);
  });
  server.on('error', (err) => {
    console.error(`Dashboard error on ${bindHost}:${bindPort} — ${err.message}`);
  });
  return server;
}

if (process.argv[1] && process.argv[1].endsWith('dashboard.js')) {
  const { createLlm } = await import('./llm.js');
  db.openDb();
  const ctx = { llm: createLlm(), config, botJids: [], log: console.log };
  startDashboard({ ctx, getState: () => ({ state: 'offline', detail: 'Standalone dashboard mode (WhatsApp not running)' }) });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>WhatsApp AI Agent — Owner Dashboard</title>
  <style>
    :root {
      --bg: #0b1120;
      --panel: #111827;
      --panel-2: #1e293b;
      --border: #283548;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --accent: #22c55e;
      --accent-dim: rgba(34, 197, 94, 0.14);
      --blue: #38bdf8;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      padding: 14px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 17px; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
      border: 1px solid var(--border); background: var(--panel-2); color: var(--muted);
    }
    .pill.ok { color: #4ade80; border-color: rgba(74, 222, 128, 0.35); background: var(--accent-dim); }
    .pill.warn { color: #fbbf24; border-color: rgba(251, 191, 36, 0.35); background: rgba(245, 158, 11, 0.12); }
    .stats { display: flex; flex-wrap: wrap; gap: 8px; }
    .qr-banner {
      margin: 14px 20px 0;
      padding: 16px;
      border: 1px solid rgba(251, 191, 36, 0.4);
      background: rgba(245, 158, 11, 0.08);
      border-radius: 12px;
      display: none;
      gap: 18px;
      align-items: center;
      flex-wrap: wrap;
    }
    .qr-banner pre {
      margin: 0;
      background: #fff;
      color: #000;
      padding: 10px;
      border-radius: 8px;
      font-family: "Consolas", "Courier New", monospace;
      font-size: 10px;
      line-height: 1.05;
    }
    main {
      flex: 1;
      display: grid;
      grid-template-columns: 1.05fr 1fr;
      gap: 16px;
      padding: 16px 20px 20px;
      min-height: 0;
    }
    @media (max-width: 960px) {
      main { grid-template-columns: 1fr; }
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      display: flex;
      flex-direction: column;
      min-height: 520px;
      max-height: calc(100vh - 120px);
      overflow: hidden;
    }
    .card-header {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .card-title { font-weight: 600; font-size: 15px; }
    .tabs { display: flex; gap: 6px; }
    .tab-btn {
      background: transparent; color: var(--muted); border: 1px solid var(--border);
      padding: 5px 10px; border-radius: 8px; font-size: 12px; cursor: pointer;
    }
    .tab-btn.active { background: var(--panel-2); color: var(--text); border-color: var(--blue); }
    .toolbar {
      padding: 10px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    input[type="text"], textarea {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 13px;
      outline: none;
    }
    input[type="text"]:focus, textarea:focus { border-color: var(--blue); }
    .grow { flex: 1; min-width: 140px; }
    button {
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { border-color: var(--blue); }
    button.primary { background: #16a34a; border-color: #16a34a; color: #fff; }
    button.primary:hover { background: #15803d; }
    button.danger { background: rgba(239, 68, 68, 0.14); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
    .list { flex: 1; overflow-y: auto; padding: 8px 16px; }
    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 0;
      border-bottom: 1px solid rgba(40, 53, 72, 0.6);
    }
    .row:last-child { border-bottom: none; }
    .row-main { min-width: 0; flex: 1; }
    .row-name { font-weight: 600; font-size: 14px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .row-meta { font-size: 12px; color: var(--muted); margin-top: 3px; }
    .row-actions { display: flex; gap: 6px; flex-shrink: 0; }
    .chat-box {
      flex: 1;
      overflow-y: auto;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .msg {
      max-width: 88%;
      padding: 10px 13px;
      border-radius: 12px;
      font-size: 13.5px;
      line-height: 1.45;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .msg.user { align-self: flex-end; background: #1d4ed8; color: #fff; border-bottom-right-radius: 4px; }
    .msg.bot { align-self: flex-start; background: var(--panel-2); border: 1px solid var(--border); border-bottom-left-radius: 4px; }
    .msg-time { font-size: 11px; color: rgba(226, 232, 240, 0.65); margin-top: 4px; }
    .suggestions {
      padding: 8px 16px 0;
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .chip {
      font-size: 11.5px;
      padding: 4px 9px;
      border-radius: 999px;
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
      cursor: pointer;
    }
    .chip:hover { color: var(--text); border-color: var(--blue); }
    .chat-input {
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      display: flex;
      gap: 8px;
      align-items: flex-end;
    }
    .chat-input textarea { flex: 1; resize: none; height: 42px; max-height: 120px; font-family: inherit; }
    .empty { text-align: center; color: var(--muted); padding: 36px 16px; font-size: 13px; }
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(0, 0, 0, 0.65);
      display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
    }
    .modal {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
      width: 100%; max-width: 680px; max-height: 80vh; display: flex; flex-direction: column; overflow: hidden;
    }
    .modal-body { padding: 12px 16px; overflow-y: auto; flex: 1; }
    .stored-msg { padding: 8px 0; border-bottom: 1px solid rgba(40,53,72,0.5); font-size: 13px; }
    .stored-msg:last-child { border-bottom: none; }
    .attachments { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; width: min(520px, 78vw); max-width: 100%; }
    .att-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .att-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .att-name { font-weight: 600; font-size: 12.5px; color: var(--text); word-break: break-all; }
    .att-actions { display: flex; gap: 6px; }
    .pdf-frame { width: 100%; height: 340px; border: 1px solid var(--border); border-radius: 6px; background: #fff; }
    .img-preview { max-width: 100%; max-height: 280px; border-radius: 6px; border: 1px solid var(--border); object-fit: contain; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>WhatsApp AI Agent</span>
      <span id="waBadge" class="pill warn">Connecting...</span>
      <span id="ownerWaBadge" class="pill warn" style="display:none;">Owner Listener...</span>
      <span id="modeBadge" class="pill">mode: log</span>
      <span id="driveBadge" class="pill">Drive: checking...</span>
      <button id="driveConnectBtn" style="display:none;" class="primary" onclick="connectDrive()">Connect Google Drive</button>
      <button id="driveSyncBtn" style="display:none;" onclick="syncDriveNow()">Sync to Drive</button>
      <button onclick="openSettings()">Settings</button>
    </div>
    <div class="stats" id="statsBar"></div>
  </header>

  <section class="qr-banner" id="qrBanner">
    <pre id="qrAscii"></pre>
    <div>
      <h3 style="margin:0 0 6px;font-size:15px;">Link Chatbot WhatsApp Number</h3>
      <p style="margin:0;font-size:13px;color:var(--muted);max-width:440px;">
        Open <strong>WhatsApp → Settings → Linked Devices → Link a Device</strong> on the Chatbot phone and scan this QR code.
      </p>
    </div>
  </section>

  <section class="qr-banner" id="ownerQrBanner">
    <pre id="ownerQrAscii"></pre>
    <div>
      <h3 style="margin:0 0 6px;font-size:15px;">Link Owner Phone (For Personal 1-on-1 Chats)</h3>
      <p style="margin:0;font-size:13px;color:var(--muted);max-width:460px;">
        Open <strong>WhatsApp → Settings → Linked Devices → Link a Device</strong> on your <strong>Owner phone</strong> and scan this QR code.
        This listener is <strong>silent &amp; read-only</strong> — it never replies to your contacts, and automatically stores allowed personal chats, PDFs, and images.
      </p>
    </div>
  </section>

  <main>
    <!-- Left panel: Chats/Groups & Saved Files -->
    <section class="card">
      <div class="card-header">
        <div class="card-title">Chats, Groups & Saved Files</div>
        <div class="tabs">
          <button class="tab-btn active" data-panel="chats" onclick="switchLeftTab('chats')">Chats & Groups</button>
          <button class="tab-btn" data-panel="media" onclick="switchLeftTab('media')">Saved Files</button>
        </div>
      </div>

      <div id="chatsPane" style="display:flex;flex-direction:column;flex:1;min-height:0;">
        <div class="toolbar">
          <input type="text" id="chatSearch" class="grow" placeholder="Search group or contact..." oninput="renderChats()" />
          <div class="tabs">
            <button class="tab-btn active" data-filter="all" onclick="setChatFilter('all')">All</button>
            <button class="tab-btn" data-filter="authorized" onclick="setChatFilter('authorized')">Granted</button>
            <button class="tab-btn" data-filter="ungranted" onclick="setChatFilter('ungranted')">Not Granted</button>
          </div>
        </div>
        <div class="toolbar" style="background:rgba(30,41,59,0.35);">
          <input type="text" id="addPhone" class="grow" placeholder="Add person by phone (e.g. 919876543210)" />
          <input type="text" id="addName" style="width:140px;" placeholder="Name (optional)" />
          <button class="primary" onclick="grantByPhone()">+ Grant Access</button>
        </div>
        <div class="list" id="chatsList"></div>
      </div>

      <div id="mediaPane" style="display:none;flex-direction:column;flex:1;min-height:0;">
        <div class="list" id="mediaList"></div>
      </div>
    </section>

    <!-- Right panel: Chat with Bot -->
    <section class="card">
      <div class="card-header">
        <div class="card-title">Chat With Bot (Ask About Stored Chats & Files)</div>
        <button onclick="loadQa()">Refresh</button>
      </div>
      <div class="suggestions">
        <span class="chip" onclick="askPreset('Which chats and groups do you have access to right now?')">Authorized chats</span>
        <span class="chip" onclick="askPreset('Summarize the latest messages across my authorized chats.')">Latest summary</span>
        <span class="chip" onclick="askPreset('What images, PDFs, or files have been shared?')">Saved files</span>
      </div>
      <div class="chat-box" id="chatBox"></div>
      <div class="chat-input">
        <textarea id="questionInput" placeholder="Ask anything about your granted chats or files... (Enter to send)"></textarea>
        <button class="primary" id="askBtn" onclick="sendQuestion()">Ask Bot</button>
      </div>
    </section>
  </main>

  <div class="modal-backdrop" id="msgsModal" onclick="if(event.target===this) closeModal()">
    <div class="modal">
      <div class="card-header">
        <div class="card-title" id="modalTitle">Stored Messages</div>
        <button onclick="closeModal()">Close</button>
      </div>
      <div class="modal-body" id="modalBody"></div>
    </div>
  </div>

  <div class="modal-backdrop" id="settingsModal" onclick="if(event.target===this) closeSettings()">
    <div class="modal" style="max-width:480px;">
      <div class="card-header">
        <div class="card-title">Agent Settings</div>
        <button onclick="closeSettings()">Close</button>
      </div>
      <div class="modal-body" style="display:flex;flex-direction:column;gap:12px;">
        <div>
          <label style="display:block;font-size:12px;color:var(--muted);margin-bottom:4px;">LLM API Key <span id="keyHint"></span></label>
          <input type="password" id="setApiKey" style="width:100%;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 10px;" placeholder="Leave blank to keep current key" />
        </div>
        <div>
          <label style="display:block;font-size:12px;color:var(--muted);margin-bottom:4px;">LLM Base URL</label>
          <input type="text" id="setBaseUrl" style="width:100%;" placeholder="https://api.groq.com/openai/v1" />
        </div>
        <div>
          <label style="display:block;font-size:12px;color:var(--muted);margin-bottom:4px;">LLM Model</label>
          <input type="text" id="setModel" style="width:100%;" placeholder="openai/gpt-oss-20b" />
        </div>
        <div>
          <label style="display:block;font-size:12px;color:var(--muted);margin-bottom:4px;">Group Reply Mode</label>
          <select id="setMode" style="width:100%;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 10px;">
            <option value="log">log (store only — silent in groups, reply in dashboard)</option>
            <option value="draft">draft (suggest replies to owner)</option>
            <option value="auto">auto (reply automatically in granted chats)</option>
          </select>
        </div>
        <div>
          <label style="display:block;font-size:12px;color:var(--muted);margin-bottom:4px;">Owner Number (optional, digits with country code)</label>
          <input type="text" id="setOwner" style="width:100%;" placeholder="e.g. 9198XXXXXXXX" />
        </div>
        <button class="primary" onclick="saveSettings()">Save Settings</button>
      </div>
    </div>
  </div>

  <script>
    let allChats = [];
    let chatFilter = 'all';
    let leftTab = 'chats';
    let qaLoaded = false;

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    async function api(url, opts) {
      const res = await fetch(url, opts);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request failed');
      return data;
    }

    function switchLeftTab(tab) {
      leftTab = tab;
      document.querySelectorAll('[data-panel]').forEach((b) => b.classList.toggle('active', b.dataset.panel === tab));
      document.getElementById('chatsPane').style.display = tab === 'chats' ? 'flex' : 'none';
      document.getElementById('mediaPane').style.display = tab === 'media' ? 'flex' : 'none';
      if (tab === 'media') loadMedia();
    }

    function setChatFilter(f) {
      chatFilter = f;
      document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b.dataset.filter === f));
      renderChats();
    }

    async function loadStatus() {
      try {
        const s = await api('/api/status');
        const wa = s.whatsapp || {};
        const badge = document.getElementById('waBadge');
        if (wa.state === 'connected') {
          badge.className = 'pill ok';
          badge.textContent = 'Bot: ' + (wa.phone || 'Connected');
        } else {
          badge.className = 'pill warn';
          badge.textContent = 'Bot: ' + (wa.detail || wa.state || 'Offline');
        }
        const ow = s.ownerWhatsapp;
        const oBadge = document.getElementById('ownerWaBadge');
        if (ow && ow.state && ow.state !== 'disabled') {
          oBadge.style.display = 'inline-flex';
          if (ow.state === 'connected') {
            oBadge.className = 'pill ok';
            oBadge.textContent = 'Owner: ' + (ow.phone || 'Connected');
          } else {
            oBadge.className = 'pill warn';
            oBadge.textContent = 'Owner: ' + (ow.detail || ow.state);
          }
        } else {
          oBadge.style.display = 'none';
        }
        document.getElementById('modeBadge').textContent = 'mode: ' + s.mode + ' | ' + s.llm.model;
        const drive = s.drive;
        const dBadge = document.getElementById('driveBadge');
        const dConnect = document.getElementById('driveConnectBtn');
        const dSync = document.getElementById('driveSyncBtn');
        if (!drive || !drive.enabled) {
          dBadge.style.display = 'none';
          dConnect.style.display = 'none';
          dSync.style.display = 'none';
        } else if (drive.connected) {
          dBadge.style.display = 'inline-flex';
          dBadge.className = drive.lastError ? 'pill warn' : 'pill ok';
          dBadge.textContent = 'Drive: Synced (' + drive.syncedMediaCount + '/' + drive.totalMediaCount + ' files)';
          dConnect.style.display = 'none';
          dSync.style.display = 'inline-block';
        } else {
          dBadge.style.display = 'inline-flex';
          dBadge.className = 'pill warn';
          dBadge.textContent = drive.hasCredentials ? 'Drive: Not Connected' : 'Drive: Missing Credentials';
          dConnect.style.display = drive.hasCredentials ? 'inline-block' : 'none';
          dSync.style.display = 'none';
        }
        document.getElementById('statsBar').innerHTML =
          '<span class="pill">Granted: ' + s.stats.authorized_chats + '</span>' +
          '<span class="pill">Messages: ' + s.stats.messages + '</span>' +
          '<span class="pill">Files: ' + s.stats.media + '</span>' +
          '<span class="pill">Q&amp;A: ' + s.stats.qa + '</span>';

        const qrBanner = document.getElementById('qrBanner');
        if (wa.qrAscii && wa.state !== 'connected') {
          qrBanner.style.display = 'flex';
          document.getElementById('qrAscii').textContent = wa.qrAscii;
        } else {
          qrBanner.style.display = 'none';
        }
        const ownerQrBanner = document.getElementById('ownerQrBanner');
        if (ow && ow.qrAscii && ow.state !== 'connected') {
          ownerQrBanner.style.display = 'flex';
          document.getElementById('ownerQrAscii').textContent = ow.qrAscii;
        } else {
          ownerQrBanner.style.display = 'none';
        }
      } catch (e) { /* ignore transient poll errors */ }
    }

    async function loadChats() {
      try {
        const data = await api('/api/chats');
        allChats = data.chats || [];
        renderChats();
      } catch (e) {
        document.getElementById('chatsList').innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
      }
    }

    function renderChats() {
      const q = (document.getElementById('chatSearch').value || '').toLowerCase();
      const filtered = allChats.filter((c) => {
        if (chatFilter === 'authorized' && !c.authorized) return false;
        if (chatFilter === 'ungranted' && c.authorized) return false;
        if (q && !c.name.toLowerCase().includes(q) && !c.jid.toLowerCase().includes(q)) return false;
        return true;
      });
      const el = document.getElementById('chatsList');
      if (!filtered.length) {
        el.innerHTML = '<div class="empty">No matching chats or groups yet. Link WhatsApp or add a phone number above.</div>';
        return;
      }
      el.innerHTML = filtered.map((c) => {
        const typeBadge = c.is_group ? '<span class="pill">Group</span>' : '<span class="pill">Person</span>';
        const accessBadge = c.authorized
          ? '<span class="pill ok">Granted</span>'
          : '<span class="pill">Not Granted</span>';
        const btn = c.managed
          ? '<button class="danger js-toggle" data-jid="' + esc(c.jid) + '" data-managed="0">Revoke</button>'
          : '<button class="primary js-toggle" data-jid="' + esc(c.jid) + '" data-managed="1">Grant Access</button>';
        const msgBtn = c.message_count > 0
          ? '<button class="js-view" data-jid="' + esc(c.jid) + '" data-name="' + esc(c.name) + '">Messages</button>'
          : '';
        const seen = c.last_seen_at ? new Date(c.last_seen_at).toLocaleString() : '';
        return '<div class="row">' +
          '<div class="row-main">' +
            '<div class="row-name">' + esc(c.name) + ' ' + typeBadge + ' ' + accessBadge + '</div>' +
            '<div class="row-meta">' + esc(c.jid) + ' · ' + c.message_count + ' stored msg(s)' + (seen ? ' · ' + esc(seen) : '') + '</div>' +
          '</div>' +
          '<div class="row-actions">' + msgBtn + btn + '</div>' +
        '</div>';
      }).join('');
    }

    document.getElementById('chatsList').addEventListener('click', (e) => {
      const toggleBtn = e.target.closest('.js-toggle');
      if (toggleBtn) {
        toggleAccess(toggleBtn.dataset.jid, toggleBtn.dataset.managed === '1');
        return;
      }
      const viewBtn = e.target.closest('.js-view');
      if (viewBtn) {
        viewMessages(viewBtn.dataset.jid, viewBtn.dataset.name);
      }
    });

    async function toggleAccess(jid, managed) {
      await api('/api/chats/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jid, managed })
      });
      await Promise.all([loadChats(), loadStatus()]);
    }

    async function grantByPhone() {
      const phone = document.getElementById('addPhone').value.trim();
      const name = document.getElementById('addName').value.trim();
      if (!phone) return;
      try {
        await api('/api/chats/access', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone, name, managed: true })
        });
        document.getElementById('addPhone').value = '';
        document.getElementById('addName').value = '';
        await Promise.all([loadChats(), loadStatus()]);
      } catch (e) {
        alert(e.message);
      }
    }

    async function viewMessages(jid, name) {
      document.getElementById('modalTitle').textContent = 'Stored Messages — ' + name;
      document.getElementById('modalBody').innerHTML = '<div class="empty">Loading...</div>';
      document.getElementById('msgsModal').style.display = 'flex';
      try {
        const data = await api('/api/chats/' + encodeURIComponent(jid) + '/messages');
        if (!data.messages.length) {
          document.getElementById('modalBody').innerHTML = '<div class="empty">No stored messages yet for this chat.</div>';
          return;
        }
        document.getElementById('modalBody').innerHTML = data.messages.map((m) => {
          const dt = new Date(m.ts).toLocaleString();
          const who = m.from_me ? 'YOU' : (m.sender_name || m.sender_jid || 'unknown');
          return '<div class="stored-msg">' +
            '<div><strong>' + esc(who) + '</strong> <span style="color:var(--muted);font-size:11px;">' + esc(dt) + '</span></div>' +
            '<div style="margin-top:3px;">' + esc(m.text || '[' + m.kind + ']') + '</div>' +
          '</div>';
        }).join('');
      } catch (e) {
        document.getElementById('modalBody').innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
      }
    }

    function closeModal() {
      document.getElementById('msgsModal').style.display = 'none';
    }

    async function openSettings() {
      try {
        const s = await api('/api/settings');
        document.getElementById('keyHint').textContent = s.hasApiKey ? '(already set)' : '(not set yet!)';
        document.getElementById('setApiKey').value = '';
        document.getElementById('setBaseUrl').value = s.llmBaseUrl || '';
        document.getElementById('setModel').value = s.llmModel || '';
        document.getElementById('setMode').value = s.botMode || 'log';
        document.getElementById('setOwner').value = s.ownerNumber || '';
        document.getElementById('settingsModal').style.display = 'flex';
      } catch (e) {
        alert(e.message);
      }
    }

    function closeSettings() {
      document.getElementById('settingsModal').style.display = 'none';
    }

    async function saveSettings() {
      try {
        await api('/api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            llmApiKey: document.getElementById('setApiKey').value,
            llmBaseUrl: document.getElementById('setBaseUrl').value,
            llmModel: document.getElementById('setModel').value,
            botMode: document.getElementById('setMode').value,
            ownerNumber: document.getElementById('setOwner').value
          })
        });
        closeSettings();
        await loadStatus();
        alert('Settings saved!');
      } catch (e) {
        alert('Failed to save settings: ' + e.message);
      }
    }

    async function connectDrive() {
      try {
        const res = await api('/api/drive/auth-url');
        window.open(res.url, '_blank', 'noopener');
      } catch (e) {
        alert(e.message);
      }
    }

    async function syncDriveNow() {
      const btn = document.getElementById('driveSyncBtn');
      btn.disabled = true;
      btn.textContent = 'Syncing...';
      try {
        const res = await api('/api/drive/sync', { method: 'POST' });
        await Promise.all([loadStatus(), loadChats()]);
        if (leftTab === 'media') await loadMedia();
        alert('Synced to Google Drive: ' + (res.mediaUploaded || 0) + ' file(s), ' + (res.chatsSynced || 0) + ' chat(s).');
      } catch (e) {
        alert('Drive sync failed: ' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Sync to Drive';
      }
    }

    async function loadMedia() {
      try {
        const data = await api('/api/media');
        const el = document.getElementById('mediaList');
        if (!data.items.length) {
          el.innerHTML = '<div class="empty">No images, documents, or files saved yet.</div>';
          return;
        }
        el.innerHTML = data.items.map((m) => {
          const sizeKB = ((m.file_size || 0) / 1024).toFixed(1);
          const chat = m.group_name || m.chat_jid || '';
          const openUrl = '/api/media/' + m.id + '/download';
          const dlUrl = openUrl + '?download=1';
          const driveBadge = m.drive_url ? ' <span class="pill ok">Drive</span>' : '';
          const driveBtn = m.drive_url ? '<a href="' + esc(m.drive_url) + '" target="_blank"><button type="button">Drive</button></a>' : '';
          return '<div class="row">' +
            '<div class="row-main">' +
              '<div class="row-name">' + esc(m.file_name) + driveBadge + '</div>' +
              '<div class="row-meta">' + sizeKB + ' KB · ' + esc(m.mime_type || '') + ' · ' + esc(chat) + (m.caption ? ' · "' + esc(m.caption) + '"' : '') + '</div>' +
            '</div>' +
            '<div class="row-actions">' +
              '<button class="js-open-chat" data-name="' + esc(m.file_name) + '">Open in Chat</button>' +
              driveBtn +
              '<a href="' + openUrl + '" target="_blank"><button type="button">Open</button></a>' +
              '<a href="' + dlUrl + '" download="' + esc(m.file_name) + '"><button type="button" class="primary">Download</button></a>' +
            '</div>' +
          '</div>';
        }).join('');
      } catch (e) {
        document.getElementById('mediaList').innerHTML = '<div class="empty">' + esc(e.message) + '</div>';
      }
    }

    document.getElementById('mediaList').addEventListener('click', (e) => {
      const btn = e.target.closest('.js-open-chat');
      if (btn) askPreset('open ' + btn.dataset.name);
    });

    function renderAttachmentHtml(a) {
      const sizeKB = ((a.file_size || 0) / 1024).toFixed(1);
      const mime = (a.mime_type || '').toLowerCase();
      const openUrl = esc(a.url);
      const dlUrl = esc(a.url + '?download=1');
      let preview = '';
      if (mime === 'application/pdf' || (a.file_name || '').toLowerCase().endsWith('.pdf')) {
        preview = '<iframe class="pdf-frame" src="' + openUrl + '" title="' + esc(a.file_name) + '"></iframe>';
      } else if (mime.startsWith('image/')) {
        preview = '<img class="img-preview" src="' + openUrl + '" alt="' + esc(a.file_name) + '" />';
      }
      return '<div class="att-card">' +
        '<div class="att-head">' +
          '<div class="att-name">' + esc(a.file_name) + ' <span style="color:var(--muted);font-weight:400;">(' + sizeKB + ' KB)</span></div>' +
          '<div class="att-actions">' +
            (a.drive_url ? '<a href="' + esc(a.drive_url) + '" target="_blank"><button type="button">Drive</button></a>' : '') +
            '<a href="' + openUrl + '" target="_blank"><button type="button">Open</button></a>' +
            '<a href="' + dlUrl + '" download="' + esc(a.file_name) + '"><button type="button" class="primary">Download</button></a>' +
          '</div>' +
        '</div>' +
        preview +
      '</div>';
    }

    function appendBubble(role, text, ts, attachments = []) {
      const box = document.getElementById('chatBox');
      const div = document.createElement('div');
      div.className = 'msg ' + role;
      const timeStr = ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const attHtml = (attachments && attachments.length)
        ? '<div class="attachments">' + attachments.map(renderAttachmentHtml).join('') + '</div>'
        : '';
      div.innerHTML = (attachments && attachments.length ? '' : esc(text)) +
        (attachments && attachments.length && text ? '<div style="margin-bottom:4px;">' + esc(text) + '</div>' : '') +
        attHtml +
        (timeStr ? '<div class="msg-time">' + esc(timeStr) + '</div>' : '');
      box.appendChild(div);
      box.scrollTop = box.scrollHeight;
    }

    async function loadQa() {
      try {
        const data = await api('/api/qa');
        const box = document.getElementById('chatBox');
        box.innerHTML = '';
        if (!data.items.length) {
          appendBubble('bot', 'Welcome! Grant access to any chat or group on the left, then ask me anything about stored messages, decisions, or saved files.', Date.now());
          return;
        }
        for (const item of data.items) {
          appendBubble('user', item.question, item.ts);
          if (item.answer) appendBubble('bot', item.answer, item.ts, item.attachments || []);
        }
        qaLoaded = true;
      } catch (e) { /* ignore */ }
    }

    function askPreset(q) {
      document.getElementById('questionInput').value = q;
      sendQuestion();
    }

    async function sendQuestion() {
      const input = document.getElementById('questionInput');
      const btn = document.getElementById('askBtn');
      const question = input.value.trim();
      if (!question) return;
      input.value = '';
      appendBubble('user', question, Date.now());
      btn.disabled = true;
      btn.textContent = 'Thinking...';
      try {
        const res = await api('/api/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ question })
        });
        appendBubble('bot', res.answer, res.ts, res.attachments || []);
        loadStatus();
      } catch (e) {
        appendBubble('bot', 'Error: ' + e.message, Date.now());
      } finally {
        btn.disabled = false;
        btn.textContent = 'Ask Bot';
      }
    }

    document.getElementById('questionInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendQuestion();
      }
    });

    loadStatus();
    loadChats();
    loadQa();
    setInterval(() => {
      loadStatus();
      if (leftTab === 'chats') loadChats();
    }, 5000);
  </script>
</body>
</html>`;
