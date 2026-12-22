import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT, DATA_DIR, DB_PATH } from './config.js';
import * as db from './db.js';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const AUTH_BASE = 'https://accounts.google.com/o/oauth2/v2/auth';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

function resolvePath(p, fallbackBase = ROOT) {
  if (!p) return null;
  return path.isAbsolute(p) ? p : path.join(fallbackBase, p);
}

function safeDriveName(name, fallback = 'chat') {
  const cleaned = String(name || fallback).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim();
  return (cleaned || fallback).slice(0, 100);
}

function escapeDriveQuery(val) {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function buildMultipartBody(metadata, fileBuffer, contentType) {
  const boundary = `wa_agent_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const metaPart =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`;
  const endPart = `\r\n--${boundary}--`;
  const body = Buffer.concat([
    Buffer.from(metaPart, 'utf8'),
    fileBuffer,
    Buffer.from(endPart, 'utf8')
  ]);
  return { boundary, body };
}

export function createDriveSync({ cfg = config, fetchImpl = fetch, log = console.log } = {}) {
  const driveCfg = cfg.google_drive || {};
  const credsPath = resolvePath(driveCfg.credentials_file || 'config/google-credentials.json', ROOT);
  const tokenPath = resolvePath(driveCfg.token_file || 'data/google-drive-token.json', ROOT);
  const statePath = path.join(DATA_DIR, 'google-drive-state.json');
  const rootFolderName = driveCfg.root_folder_name || 'WhatsApp-AI-Agent';

  const folderCache = new Map();
  let state = loadState();
  let inFlight = null;

  function loadCredentials() {
    if (!credsPath || !fs.existsSync(credsPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      const c = raw.installed || raw.web || raw;
      if (!c.client_id || !c.client_secret) return null;
      return {
        clientId: c.client_id,
        clientSecret: c.client_secret,
        tokenUri: c.token_uri || 'https://oauth2.googleapis.com/token',
        redirectUri: c.redirect_uris?.[0] || 'http://localhost'
      };
    } catch {
      return null;
    }
  }

  function loadToken() {
    if (!tokenPath || !fs.existsSync(tokenPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
    } catch {
      return null;
    }
  }

  function saveToken(token) {
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, JSON.stringify(token, null, 2));
  }

  function loadState() {
    try {
      if (fs.existsSync(statePath)) return JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch { /* ignore */ }
    return { lastSyncAt: null, lastError: null, dbFileId: null, rootFolderId: null };
  }

  function saveState() {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    } catch { /* ignore */ }
  }

  function getAuthUrl(redirectUri) {
    const creds = loadCredentials();
    if (!creds) throw new Error('Google credentials file missing or invalid.');
    const url = new URL(AUTH_BASE);
    url.searchParams.set('client_id', creds.clientId);
    url.searchParams.set('redirect_uri', redirectUri || creds.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', DRIVE_SCOPE);
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    return url.toString();
  }

  async function exchangeCode(code, redirectUri) {
    const creds = loadCredentials();
    if (!creds) throw new Error('Google credentials file missing or invalid.');
    const params = new URLSearchParams({
      code,
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      redirect_uri: redirectUri || creds.redirectUri,
      grant_type: 'authorization_code'
    });
    const res = await fetchImpl(creds.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error_description || data.error || `OAuth token exchange failed (${res.status})`);
    }
    const existing = loadToken() || {};
    const token = {
      ...existing,
      ...data,
      refresh_token: data.refresh_token || existing.refresh_token,
      expiry_date: Date.now() + (Number(data.expires_in || 3600) * 1000)
    };
    saveToken(token);
    return token;
  }

  async function getAccessToken() {
    const creds = loadCredentials();
    const token = loadToken();
    if (!creds || !token) throw new Error('Google Drive is not connected yet.');
    if (token.access_token && (!token.expiry_date || token.expiry_date - 60_000 > Date.now())) {
      return token.access_token;
    }
    if (!token.refresh_token) {
      throw new Error('Google Drive refresh token missing — please reconnect Google Drive.');
    }
    const params = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: token.refresh_token,
      grant_type: 'refresh_token'
    });
    const res = await fetchImpl(creds.tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString()
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error_description || data.error || `Token refresh failed (${res.status})`);
    }
    const updated = {
      ...token,
      ...data,
      refresh_token: data.refresh_token || token.refresh_token,
      expiry_date: Date.now() + (Number(data.expires_in || 3600) * 1000)
    };
    saveToken(updated);
    return updated.access_token;
  }

  async function driveRequest(url, options = {}) {
    const accessToken = await getAccessToken();
    const res = await fetchImpl(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(options.headers || {})
      }
    });
    return res;
  }

  async function ensureFolder(name, parentId = null) {
    const safeName = safeDriveName(name, 'folder');
    const cacheKey = `${parentId || 'root'}:${safeName}`;
    if (folderCache.has(cacheKey)) return folderCache.get(cacheKey);

    const parentFilter = parentId ? ` and '${escapeDriveQuery(parentId)}' in parents` : '';
    const q = `mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQuery(safeName)}' and trashed = false${parentFilter}`;
    const searchUrl = `${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`;
    const searchRes = await driveRequest(searchUrl);
    if (searchRes.ok) {
      const data = await searchRes.json();
      if (data.files && data.files.length > 0) {
        folderCache.set(cacheKey, data.files[0].id);
        return data.files[0].id;
      }
    }

    const meta = {
      name: safeName,
      mimeType: 'application/vnd.google-apps.folder',
      ...(parentId ? { parents: [parentId] } : {})
    };
    const createRes = await driveRequest(`${DRIVE_API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta)
    });
    const created = await createRes.json();
    if (!createRes.ok) {
      throw new Error(created.error?.message || `Failed to create Drive folder "${safeName}"`);
    }
    folderCache.set(cacheKey, created.id);
    return created.id;
  }

  async function uploadOrUpdateFile({ name, parentId, mimeType, buffer, existingFileId = null }) {
    if (existingFileId) {
      const { boundary, body } = buildMultipartBody({ name }, buffer, mimeType);
      const patchRes = await driveRequest(
        `${DRIVE_UPLOAD_API}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,webViewLink`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body
        }
      );
      if (patchRes.ok) return patchRes.json();
      if (patchRes.status !== 404) {
        const err = await patchRes.json().catch(() => ({}));
        throw new Error(err.error?.message || `Drive update failed (${patchRes.status})`);
      }
    }

    const meta = {
      name,
      ...(parentId ? { parents: [parentId] } : {})
    };
    const { boundary, body } = buildMultipartBody(meta, buffer, mimeType);
    const postRes = await driveRequest(
      `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,webViewLink`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body
      }
    );
    const created = await postRes.json();
    if (!postRes.ok) {
      throw new Error(created.error?.message || `Drive upload failed (${postRes.status})`);
    }
    return created;
  }

  async function ensureChatFolders(chat) {
    const rootId = state.rootFolderId || await ensureFolder(rootFolderName, null);
    if (state.rootFolderId !== rootId) {
      state.rootFolderId = rootId;
      saveState();
    }
    const chatLabel = safeDriveName(chat?.name || chat?.jid?.replace(/@.*$/, ''), 'chat');
    const chatFolderId = chat?.drive_folder_id || await ensureFolder(chatLabel, rootId);
    const filesFolderId = await ensureFolder('files', chatFolderId);
    return { rootId, chatFolderId, filesFolderId };
  }

  async function syncMediaRow(mediaRow) {
    if (!mediaRow?.file_path || !fs.existsSync(mediaRow.file_path)) return null;
    const chat = db.getChat(mediaRow.chat_jid) || { jid: mediaRow.chat_jid, name: mediaRow.group_name };
    const { chatFolderId, filesFolderId } = await ensureChatFolders(chat);
    const buffer = fs.readFileSync(mediaRow.file_path);
    const uploaded = await uploadOrUpdateFile({
      name: mediaRow.file_name || path.basename(mediaRow.file_path),
      parentId: filesFolderId,
      mimeType: mediaRow.mime_type || 'application/octet-stream',
      buffer,
      existingFileId: mediaRow.drive_file_id || null
    });
    const syncedAt = Date.now();
    db.setMediaDriveSync(mediaRow.id, {
      driveFileId: uploaded.id,
      driveUrl: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
      syncedAt
    });
    db.setChatDriveSync(chat.jid, { folderId: chatFolderId, syncedAt });
    return uploaded;
  }

  async function syncChat(chatJid) {
    const chat = db.getChat(chatJid);
    if (!chat) return null;
    const messages = db.listChatMessagesForExport(chatJid);
    if (!messages.length) return null;

    const { chatFolderId } = await ensureChatFolders(chat);
    const lines = messages.map((m) => {
      const dt = new Date(m.ts).toISOString().replace('T', ' ').slice(0, 19);
      const who = m.from_me ? 'YOU' : (m.sender_name || m.sender_jid?.replace(/@.*$/, '') || 'unknown');
      const filePart = m.media_file_name
        ? ` [File: ${m.media_file_name}${m.media_drive_url ? ` (${m.media_drive_url})` : ''}]`
        : '';
      return `[${dt}] ${who}: ${m.text || `[${m.kind}]`}${filePart}`;
    });
    const buffer = Buffer.from(lines.join('\n') + '\n', 'utf8');
    const uploaded = await uploadOrUpdateFile({
      name: 'chat.txt',
      parentId: chatFolderId,
      mimeType: 'text/plain',
      buffer,
      existingFileId: chat.drive_chat_file_id || null
    });
    const syncedAt = Date.now();
    db.setChatDriveSync(chatJid, {
      folderId: chatFolderId,
      chatFileId: uploaded.id,
      syncedAt
    });
    return uploaded;
  }

  async function syncDatabase() {
    if (!fs.existsSync(DB_PATH)) return null;
    const rootId = state.rootFolderId || await ensureFolder(rootFolderName, null);
    if (state.rootFolderId !== rootId) {
      state.rootFolderId = rootId;
    }
    const buffer = fs.readFileSync(DB_PATH);
    const uploaded = await uploadOrUpdateFile({
      name: 'agent.db',
      parentId: rootId,
      mimeType: 'application/x-sqlite3',
      buffer,
      existingFileId: state.dbFileId || null
    });
    state.dbFileId = uploaded.id;
    saveState();
    return uploaded;
  }

  function isConnected() {
    return Boolean(loadCredentials() && loadToken());
  }

  async function syncAll({ forceChats = false } = {}) {
    if (!driveCfg.enabled) return { ok: false, reason: 'disabled' };
    if (!isConnected()) return { ok: false, reason: 'not_connected' };
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        let mediaUploaded = 0;
        let chatsSynced = 0;

        // 1. Upload all unsynced files (PDF, DOCX, images, etc.)
        const unsynced = db.listUnsyncedMedia(100);
        for (const md of unsynced) {
          await syncMediaRow(md);
          mediaUploaded += 1;
        }

        // 2. Sync authorized chats that have new messages since last Drive sync
        const allowedGroups = cfg.allowed_groups ?? [];
        const hasWildcard = allowedGroups.includes('all') || allowedGroups.includes('*');
        const chats = db.listChats(200).filter((c) => c.managed === 1 || hasWildcard);
        for (const c of chats) {
          const msgs = db.listChatMessagesForExport(c.jid);
          if (!msgs.length) continue;
          const latestMsgTs = msgs[msgs.length - 1]?.ts || 0;
          if (forceChats || !c.drive_synced_at || latestMsgTs > c.drive_synced_at || mediaUploaded > 0) {
            await syncChat(c.jid);
            chatsSynced += 1;
          }
        }

        // 3. Upload SQLite database snapshot if anything changed or never synced
        let dbSynced = false;
        if (mediaUploaded > 0 || chatsSynced > 0 || !state.dbFileId) {
          await syncDatabase();
          dbSynced = true;
        }

        state.lastSyncAt = Date.now();
        state.lastError = null;
        saveState();
        if (mediaUploaded || chatsSynced || dbSynced) {
          log?.(`Google Drive sync: ${mediaUploaded} file(s), ${chatsSynced} chat(s), db=${dbSynced}`);
        }
        return { ok: true, mediaUploaded, chatsSynced, dbSynced, lastSyncAt: state.lastSyncAt };
      } catch (err) {
        state.lastError = err.message;
        saveState();
        log?.(`Google Drive sync error: ${err.message}`);
        return { ok: false, error: err.message };
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  }

  async function syncChatAfterMessage(chatJid) {
    if (!driveCfg.enabled || !driveCfg.sync_on_message || !isConnected()) return;
    try {
      const unsynced = db.listUnsyncedMedia(20).filter((m) => m.chat_jid === chatJid);
      for (const md of unsynced) {
        await syncMediaRow(md);
      }
      await syncChat(chatJid);
      state.lastSyncAt = Date.now();
      state.lastError = null;
      saveState();
    } catch (err) {
      state.lastError = err.message;
      saveState();
      log?.(`Google Drive live sync failed: ${err.message}`);
    }
  }

  function status() {
    const creds = loadCredentials();
    const token = loadToken();
    const allMedia = db.listMedia({ limit: 500 });
    const syncedMediaCount = allMedia.filter((m) => Boolean(m.drive_file_id)).length;
    return {
      enabled: driveCfg.enabled !== false,
      hasCredentials: Boolean(creds),
      connected: Boolean(creds && token),
      rootFolderName,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
      syncedMediaCount,
      totalMediaCount: allMedia.length
    };
  }

  return {
    getAuthUrl,
    exchangeCode,
    ensureFolder,
    uploadOrUpdateFile,
    syncMediaRow,
    syncChat,
    syncDatabase,
    syncAll,
    syncChatAfterMessage,
    isConnected,
    status
  };
}
