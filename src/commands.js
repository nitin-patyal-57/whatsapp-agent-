import * as db from './db.js';
import { config } from './config.js';
import { classifySender, ensureContact } from './classify.js';
import { getTodaysMeetings } from './secretary.js';

const CMD_PREFIX = '/';

/**
 * Parse a WhatsApp command from message text.
 * Returns { command, args, raw } or null if not a command.
 */
export function parseCommand(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith(CMD_PREFIX)) return null;

  const match = trimmed.match(/^\/(\w+)(?:\s+(.*))?$/);
  if (!match) return null;

  return {
    command: match[1].toLowerCase(),
    args: match[2] ? match[2].trim() : '',
    raw: trimmed
  };
}

/**
 * Check if a sender is the owner (allowed to issue owner commands).
 * When fromMe is true (not a bot echo), the message came directly from the linked account.
 */
function isOwner(senderJid, fromMe = false, ownerOverride = null, altJid = null) {
  if (fromMe) return true;
  const owner = (ownerOverride || config.owner_number || '').replace(/[^0-9]/g, '');
  if (!owner) return false;
  for (const candidate of [senderJid, altJid]) {
    const normalized = String(candidate || '').replace(/@.*$/, '').replace(/[^0-9]/g, '');
    if (!normalized) continue;
    if (normalized === owner) return true;
    // Also match 10-digit local number when country code was omitted in OWNER_NUMBER
    if (owner.length === 10 && normalized.length >= 11 && normalized.length <= 13 && normalized.endsWith(owner)) {
      return true;
    }
  }
  return false;
}

/**
 * Check if a sender is allowed to use Q&A.
 */
function canAsk(senderJid, chatJid, { fromMe = false, isAuthorized = false, ownerNumber = null, altJid = null } = {}) {
  // Owner can always ask
  if (isOwner(senderJid, fromMe, ownerNumber, altJid)) return true;

  // Blocked contacts or blocked senders cannot ask
  const contact = db.getContact(senderJid);
  if (contact?.is_blocked) return false;
  const blocked = config.rules?.guards?.blockedSenders ?? [];
  const senderNum = String(senderJid || '').replace(/@.*$/, '');
  if (blocked.some((b) => String(b).replace(/@.*$/, '') === senderNum)) return false;

  // Anyone in an authorized/selected chat can ask questions from stored chats
  if (isAuthorized) return true;

  const chat = db.getChat(chatJid);
  if (chat?.managed === 1) return true;

  const cls = contact?.classification || 'unknown';
  return cls === 'vip' || cls === 'saved';
}

function resolveTargetChat(target, currentChatJid, currentChatName) {
  const trimmed = String(target || '').trim();
  if (!trimmed) return null;

  if (trimmed.toLowerCase() === 'this' || trimmed === '.') {
    if (!currentChatJid) return null;
    const existing = db.getChat(currentChatJid);
    if (existing) return existing;
    return db.upsertChat({ jid: currentChatJid, name: currentChatName || null, is_group: currentChatJid.endsWith('@g.us') ? 1 : 0 });
  }

  // Numbered index from /chats (1..999)
  if (/^\d{1,3}$/.test(trimmed)) {
    const idx = parseInt(trimmed, 10) - 1;
    const all = db.listChats(50);
    if (idx >= 0 && idx < all.length) return all[idx];
  }

  const byJid = db.getChat(trimmed);
  if (byJid) return byJid;

  const allChats = db.listChats(200);
  const digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.length >= 7 && !trimmed.includes('@') && /^\+?[\d\s-]+$/.test(trimmed)) {
    const dmJid = `${digits}@s.whatsapp.net`;
    const byNum = allChats.find((c) => {
      if (c.jid === dmJid) return true;
      if (c.is_group) return false;
      const cDigits = c.jid.replace(/@.*$/, '').replace(/[^0-9]/g, '');
      return cDigits === digits || (digits.length === 10 && cDigits.length >= 11 && cDigits.endsWith(digits));
    });
    if (byNum) return byNum;
    return db.upsertChat({ jid: dmJid, name: null, is_group: 0 });
  }

  return allChats.find((c) => c.name && c.name.toLowerCase().includes(trimmed.toLowerCase())) || null;
}

/**
 * Execute a command. Returns { reply, action?, question?, fileRequest? } or null if not handled.
 * ctx = { send, log, sock, botJids, llm }
 */
export async function executeCommand({ command, args, senderJid, senderName, chatJid, chatName, fromMe = false, isAuthorized = false, ownerNumber = null, altJid = null, ctx }) {
  const owner = isOwner(senderJid, fromMe, ownerNumber ?? ctx?.config?.owner_number, altJid);

  switch (command) {
    case 'help':
    case 'start':
      return {
        reply: `*WhatsApp AI Agent — Commands*\n\n` +
          `Just type any question here (or use /ask <question>) to query your stored chats & files.\n\n` +
          `/chats — List all groups & contacts (with numbers)\n` +
          `/allow <#|name|number|this> — Grant bot access to read & store a chat\n` +
          `/deny <#|name|number|this> — Revoke access & stop storing a chat\n` +
          `/ask <question> — Ask about stored chats & files\n` +
          `/media — List stored images, documents & files\n` +
          `/getfile <file_name> — Download a stored file\n` +
          `/status — Bot status and stats\n` +
          `/vip <number> — Mark contact as VIP\n` +
          `/block <number> — Block a contact`
      };

    case 'status': {
      if (!owner) {
        return { reply: 'Sorry, /status is owner-only.' };
      }
      const s = db.stats();
      const managed = db.listManagedChats();
      return {
        reply: `*Bot Status*\n` +
          `Mode: ${config.mode}\n` +
          `Authorized (managed) chats: ${managed.length}\n` +
          `Messages stored: ${s.messages}\n` +
          `Chats seen: ${s.chats}\n` +
          `Contacts: ${s.contacts}\n` +
          `Q&A: ${s.qa}\n` +
          `Auto-replies: ${s.auto_replies}\n` +
          `LLM: ${config.llm.model} @ ${config.llm.base_url}`
      };
    }

    case 'chats':
    case 'allowed':
    case 'list': {
      if (!owner) {
        return { reply: 'Sorry, /chats is owner-only.' };
      }
      const all = db.listChats(50);
      const cfgAllowed = config.allowed_groups ?? [];
      let reply = `*Chats & Access Control*\n`;
      if (cfgAllowed.length) {
        reply += `Config allowed_groups: ${cfgAllowed.join(', ')}\n`;
      }
      reply += `\n`;
      if (all.length === 0) {
        reply += `No chats seen yet. Wait for a message or use /allow <phone_number>.\n`;
      } else {
        all.forEach((c, i) => {
          const icon = c.managed ? '✅' : '⬜';
          const kind = c.is_group ? 'group' : 'person';
          const label = c.name || c.jid.replace(/@.*$/, '');
          reply += `${i + 1}. ${icon} ${label} (${kind})\n`;
        });
        reply += `\nReply with \`/allow <number or name>\` to grant access, or \`/deny <number or name>\` to revoke.`;
      }
      return { reply };
    }

    case 'pause': {
      if (!owner) {
        return { reply: 'Sorry, /pause is owner-only.' };
      }
      const parts = args.split(/\s+/);
      const targetGroup = parts[0] || 'all';
      const hours = parts[1] ? parseInt(parts[1], 10) : 24;
      return {
        reply: `Auto-replies paused for ${targetGroup} for ${hours} hour(s).`
      };
    }

    case 'resume': {
      if (!owner) {
        return { reply: 'Sorry, /resume is owner-only.' };
      }
      const targetGroup = args || 'all';
      return {
        reply: `Auto-replies resumed for ${targetGroup}.`
      };
    }

    case 'allow': {
      if (!owner) {
        return { reply: 'Sorry, /allow is owner-only.' };
      }
      const target = args.trim();
      if (!target) {
        return { reply: 'Usage: /allow <group_name | phone_number | jid | this>\nExample: /allow 919876543210' };
      }
      const chat = resolveTargetChat(target, chatJid, chatName);
      if (chat) {
        db.setChatManaged(chat.jid, true);
        return { reply: `\u2705 Storage authorized for: ${chat.name || chat.jid}\nMessages from this chat will now be stored and used for Q&A.` };
      }
      return { reply: `\u274c Chat not found: ${target}. Send a message in that chat first, or pass the phone number (e.g. /allow 919876543210).` };
    }

    case 'deny': {
      if (!owner) {
        return { reply: 'Sorry, /deny is owner-only.' };
      }
      const target = args.trim();
      if (!target) {
        return { reply: 'Usage: /deny <group_name | phone_number | jid | this>' };
      }
      const chat = resolveTargetChat(target, chatJid, chatName);
      if (chat) {
        db.setChatManaged(chat.jid, false);
        return { reply: `\u274c Storage denied for: ${chat.name || chat.jid}\nMessages from this chat will no longer be stored.` };
      }
      return { reply: `\u274c Chat not found: ${target}` };
    }

    case 'vip': {
      if (!owner) {
        return { reply: 'Sorry, /vip is owner-only.' };
      }
      const number = args.trim().replace(/[^0-9]/g, '');
      if (!number) {
        return { reply: 'Usage: /vip <number>' };
      }
      db.upsertContact({ jid: `${number}@s.whatsapp.net`, phone: number, is_vip: 1, classification: 'vip' });
      return {
        reply: `${number} marked as VIP.`
      };
    }

    case 'block': {
      if (!owner) {
        return { reply: 'Sorry, /block is owner-only.' };
      }
      const number = args.trim().replace(/[^0-9]/g, '');
      if (!number) {
        return { reply: 'Usage: /block <number>' };
      }
      db.upsertContact({ jid: `${number}@s.whatsapp.net`, phone: number, is_blocked: 1, classification: 'blocked' });
      return {
        reply: `${number} blocked.`
      };
    }

    case 'brief': {
      if (!owner) {
        return { reply: 'Sorry, /brief is owner-only.' };
      }
      const meetings = getTodaysMeetings();
      let brief = `*📅 Today's Meetings*\n\n`;
      if (meetings.length === 0) {
        brief += 'No meetings scheduled for today.';
      } else {
        for (const m of meetings) {
          const startTime = m.start_at ? new Date(m.start_at).toLocaleTimeString('en-IN', {
            timeZone: 'Asia/Kolkata',
            hour: '2-digit',
            minute: '2-digit'
          }) : 'TBD';
          brief += `• ${m.title}\n`;
          brief += `  ⏰ ${startTime} IST\n`;
          brief += `  ⏱ ${m.duration_min ?? 60} min\n`;
          if (m.meet_link) brief += `  🔗 ${m.meet_link}\n`;
          brief += '\n';
        }
      }
      brief += `\nUse /ask <question> to query chat history.`;
      return { reply: brief };
    }

    case 'media': {
      if (!owner) {
        return { reply: 'Sorry, /media is owner-only.' };
      }
      const mediaFiles = db.listMedia({ limit: 10 });
      if (!mediaFiles.length) {
        return { reply: 'No media files stored yet.' };
      }
      let reply = `*📁 Stored Media Files*\n\n`;
      for (const m of mediaFiles) {
        const sizeKB = (m.file_size / 1024).toFixed(1);
        reply += `• ${m.file_name}\n`;
        reply += `  📏 ${sizeKB} KB | ${m.mime_type}\n`;
        reply += `  📅 ${new Date(m.created_at * 1000).toLocaleDateString('en-IN')}\n\n`;
      }
      reply += `Use /getfile <file_name> to receive it.`;
      return { reply };
    }

    case 'getfile': {
      if (!owner) {
        return { reply: 'Sorry, /getfile is owner-only.' };
      }
      const fileName = args.trim();
      if (!fileName) {
        return { reply: 'Usage: /getfile <file_name>' };
      }
      const allMedia = db.listMedia({ limit: 200 });
      const lower = fileName.toLowerCase();
      const media =
        allMedia.find((m) => String(m.file_name || '').toLowerCase() === lower) ||
        allMedia.find((m) => String(m.file_name || '').toLowerCase().includes(lower));
      if (!media) {
        return { reply: `File not found: ${fileName}` };
      }
      return {
        fileRequest: {
          filePath: media.file_path,
          fileName: media.file_name,
          mimeType: media.mime_type || 'application/octet-stream'
        }
      };
    }

    case 'ask': {
      const question = args.trim();
      if (!question) {
        return { reply: 'Usage: /ask <your question>' };
      }
      return { action: 'ask', question };
    }

    default:
      return {
        reply: `Unknown command: /${command}. Type /help for available commands.`
      };
  }
}

export { CMD_PREFIX, isOwner, canAsk };
