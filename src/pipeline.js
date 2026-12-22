import * as db from './db.js';
import { shouldReply } from './rules.js';
import { parseCommand, executeCommand, isOwner, canAsk } from './commands.js';
import { classifySender, ensureContact } from './classify.js';
import { handleMeetingRequest, handleSlotSelection, getTodaysMeetings } from './secretary.js';
import { config } from './config.js';
import { jidNormalizedUser } from '@whiskeysockets/baileys';

const STALE_MS = 10 * 60 * 1000; // never reply to messages older than 10 minutes

function sameJid(a, b) {
  if (!a || !b) return false;
  try { return jidNormalizedUser(a).split('@')[0] === jidNormalizedUser(b).split('@')[0]; }
  catch { return String(a).split('@')[0] === String(b).split('@')[0]; }
}

function getAuthorizedScope(activeConfig) {
  const allowedGroups = activeConfig?.allowed_groups ?? activeConfig?.rules?.guards?.allowedGroups ?? [];
  const hasWildcard = allowedGroups.includes('all') || allowedGroups.includes('*');
  if (hasWildcard) return { hasWildcard: true, chats: db.listChats(200), jids: null };

  const allChats = db.listChats(200);
  const authorizedChats = allChats.filter((c) =>
    c.managed === 1 ||
    allowedGroups.some((g) => isEntryMatch({ entry: g, chatJid: c.jid, chatName: c.name, isGroup: c.is_group === 1 }))
  );
  return {
    hasWildcard: false,
    chats: authorizedChats,
    jids: authorizedChats.map((c) => c.jid)
  };
}

function isEntryMatch({ entry, chatJid, chatName, isGroup }) {
  const e = String(entry || '').trim();
  if (!e) return false;
  if (e === chatJid) return true;
  if (chatName && e.toLowerCase() === String(chatName).toLowerCase()) return true;
  if (!isGroup) {
    const entryDigits = e.replace(/[^0-9]/g, '');
    const jidDigits = String(chatJid || '').replace(/@.*$/, '').replace(/[^0-9]/g, '');
    if (entryDigits.length >= 7 && entryDigits === jidDigits) return true;
  }
  return false;
}

function buildReplyHistory(chatJid, queryText, excludeMessageId) {
  const recent = db.recentMessages(chatJid, 12);
  const hits = queryText ? db.searchMessages(queryText, 15) : [];
  const mediaHits = queryText ? db.searchMedia(queryText, 5) : [];
  const seen = new Set();
  const merged = [];
  for (const m of [...hits, ...recent]) {
    if (!m || m.id === excludeMessageId || seen.has(m.id)) continue;
    seen.add(m.id);
    merged.push(m);
  }
  merged.sort((a, b) => a.ts - b.ts);
  for (const md of mediaHits) {
    merged.push({
      id: `media-${md.id}`,
      ts: (md.created_at || 0) * 1000,
      group_name: md.group_name,
      sender_name: md.sender_name || 'someone',
      text: `[Stored file: ${md.file_name} (${md.mime_type || 'file'}, ${md.file_size || 0} bytes)${md.caption ? ` — caption: ${md.caption}` : ''}]`
    });
  }
  return merged;
}

/**
 * Store a message, classify sender, handle commands, handle meeting requests,
 * extract events, and reply if rules say so.
 * ctx = { llm, config, botJids, send, log, sock, recentSentIds, downloadMedia }
 */
export async function handleMessage(ctx, msg) {
  const { llm, config: ctxConfig, botJids = [], send, log, recentSentIds } = ctx;
  const activeConfig = ctxConfig || config;
  const rules = activeConfig.rules;
  const mode = (activeConfig.mode || rules.mode || 'log').toLowerCase();

  // Never process echoes of messages sent by this bot
  if (msg.waId && recentSentIds?.has(msg.waId)) {
    return { stored: false, replied: false, reason: 'bot echo' };
  }
  if (ctx.isRecentEcho?.(msg.groupJid ?? msg.senderJid, msg.text)) {
    return { stored: false, replied: false, reason: 'bot echo' };
  }

  // Ensure chat row exists for discovery (/chats, /allow)
  const chatJid = msg.groupJid ?? (msg.senderJid ?? 'unknown');
  const senderJid = msg.senderJid ?? chatJid;
  const ownerNum = activeConfig.owner_number || activeConfig.ownerNumber || '';
  const isGroup = msg.isGroup ?? false;
  const isSelfChat = !isGroup && !!msg.fromMe && botJids.some((b) => sameJid(chatJid, b));
  const isOwnerDm = !isGroup && !msg.fromMe && isOwner(senderJid, false, ownerNum, msg.senderAltJid);
  const isBotDirectChat = isSelfChat || isOwnerDm;

  const discoveredName = msg.groupName ?? (!isGroup && !msg.fromMe ? msg.senderName : null) ?? null;

  let existingChat = null;
  let chatRow = null;
  if (!isSelfChat) {
    existingChat = db.getChat(chatJid);
    chatRow = db.upsertChat({
      jid: chatJid,
      name: discoveredName,
      is_group: isGroup ? 1 : 0
    });
  }
  const effectiveChatName = discoveredName || chatRow?.name || existingChat?.name || null;

  // ---- Authorization check: only store from authorized (selected) chats ----
  const isManaged = chatRow?.managed === 1;
  const allowedGroups = activeConfig.allowed_groups ?? rules?.guards?.allowedGroups ?? [];
  const hasWildcard = allowedGroups.includes('all') || allowedGroups.includes('*');
  const matchesConfigEntry = allowedGroups.some((g) =>
    isEntryMatch({ entry: g, chatJid, chatName: effectiveChatName, isGroup })
  );
  const isExplicitlyAllowed = isManaged || matchesConfigEntry;
  const isAuthorized = !isSelfChat && (isExplicitlyAllowed || hasWildcard);

  const cmd = parseCommand(msg.text);
  const senderIsOwner = isOwner(senderJid, !!msg.fromMe, ownerNum, msg.senderAltJid);

  // Allow owner commands (e.g. /allow, /chats, /help, /ask) even before a chat is authorized
  if (cmd && (isAuthorized || senderIsOwner || isBotDirectChat)) {
    let triggerMessageId = null;
    if (isAuthorized && !isBotDirectChat) {
      ensureContact(senderJid, msg.senderName ?? null, msg.senderJid ? msg.senderJid.replace(/@.*$/, '') : null);
      const saved = db.saveMessage(msg);
      if (saved?.isDuplicate) return { stored: false, replied: false, reason: 'duplicate' };
      triggerMessageId = saved?.id ?? null;
    }

    const cmdResult = await executeCommand({
      command: cmd.command,
      args: cmd.args,
      senderJid,
      senderName: msg.senderName,
      chatJid,
      chatName: effectiveChatName,
      fromMe: !!msg.fromMe,
      isAuthorized,
      ownerNumber: ownerNum,
      altJid: msg.senderAltJid,
      ctx
    });

    if (cmdResult) {
      let replyText = cmdResult.reply || null;
      if (cmdResult.action === 'ask') {
        replyText = await handleAsk({
          question: cmdResult.question,
          senderJid,
          senderName: msg.senderName,
          chatJid,
          fromMe: !!msg.fromMe,
          isAuthorized: isAuthorized || isBotDirectChat,
          ctx
        });
      }

      if (send) {
        try {
          if (cmdResult.fileRequest) {
            await send(chatJid, { document: cmdResult.fileRequest });
          } else if (replyText) {
            await send(chatJid, replyText);
          }
          if (replyText || cmdResult.fileRequest) {
            db.saveAutoReplyLog({
              triggerMessageId,
              chatJid,
              senderJid,
              mode: 'command',
              reason: `command: ${cmd.command}`,
              replyText: replyText || cmdResult.fileRequest?.fileName || '',
              sent: 1,
              sentAt: Date.now()
            });
          }
        } catch (err) {
          log?.(`   command send failed: ${err.message}`);
        }
      }
      return {
        stored: isAuthorized,
        replied: Boolean(replyText || cmdResult.fileRequest),
        reason: `command: ${cmd.command}`
      };
    }
  }

  // ---- Direct chat with the bot (Self-Chat "Message Yourself" or Owner DM) ----
  // Answers any natural question from the database regardless of BOT_MODE,
  // and does not pollute the archived chats table with bot Q&A chatter.
  if (isBotDirectChat && msg.text && msg.text.trim()) {
    const trimmed = msg.text.trim();
    if (/^(hi|hello|hey|hlo|namaste)(\s+(bot|agent|assistant|there))?[!.]*$/i.test(trimmed)) {
      const scope = getAuthorizedScope(activeConfig);
      const greeting =
        `Hi! I'm your WhatsApp AI Assistant.\n` +
        `Authorized chats right now: *${scope.hasWildcard ? 'ALL' : scope.chats.length}*.\n\n` +
        `• Send \`/chats\` to see & select which chats/groups I can read\n` +
        `• Send \`/allow <number or name>\` to grant access\n` +
        `• Ask me any question about your stored chats & files anytime!`;
      if (send) await send(chatJid, greeting).catch(() => {});
      return { stored: false, replied: true, reason: 'bot direct greeting' };
    }

    const { answer, attachments, directFileMatched } = await handleAskDetailed({
      question: trimmed,
      senderJid,
      senderName: msg.senderName,
      chatJid,
      fromMe: !!msg.fromMe,
      isAuthorized: true,
      ctx
    });
    if (answer && send) {
      try {
        await send(chatJid, answer);
        const wantsFileSent = directFileMatched || /\b(send|get|download|open|share)\b/i.test(trimmed);
        if (wantsFileSent && attachments?.length) {
          for (const att of attachments.slice(0, 3)) {
            const md = db.getMediaById(att.id);
            if (md?.file_path) {
              await send(chatJid, {
                document: {
                  filePath: md.file_path,
                  fileName: md.file_name,
                  mimeType: md.mime_type || 'application/octet-stream'
                }
              });
            }
          }
        }
        db.saveAutoReplyLog({
          triggerMessageId: null,
          chatJid,
          senderJid,
          mode: 'bot_chat',
          reason: 'bot direct Q&A',
          replyText: answer,
          sent: 1,
          sentAt: Date.now()
        });
      } catch (err) {
        log?.(`   bot direct reply failed: ${err.message}`);
      }
    }
    return { stored: false, replied: Boolean(answer), reason: 'bot direct Q&A' };
  }

  if (!isAuthorized) {
    // Chat not authorized — do not store message, contact, or media; do not reply or extract
    return {
      stored: false,
      replied: false,
      reason: 'chat not authorized',
      classification: 'unknown'
    };
  }

  // Do not store empty/encrypted placeholders so a subsequent decrypted retry can be saved cleanly
  if ((msg.kind === 'unknown' || msg.kind === 'secretEncryptedMessage') && !msg.text && !msg.hasMedia) {
    return {
      stored: false,
      replied: false,
      reason: 'placeholder message',
      classification: 'unknown'
    };
  }

  const contact = ensureContact(senderJid, msg.senderName ?? null, msg.senderJid ? msg.senderJid.replace(/@.*$/, '') : null);
  const classification = contact?.classification ?? classifySender(senderJid, msg.senderName ?? null, senderJid ? senderJid.replace(/@.*$/, '') : null);

  // Download media only for authorized chats
  if (ctx.downloadMedia && !msg.mediaFilePath) {
    await ctx.downloadMedia(msg);
  }

  // Store the message
  const saveResult = db.saveMessage(msg);
  if (!saveResult || saveResult.isDuplicate) return { stored: false, replied: false, reason: 'duplicate' };
  const messageId = saveResult.id;

  // Sync chat & any new files to Google Drive in the background
  ctx.driveSync?.syncChatAfterMessage?.(chatJid).catch(() => {});

  if (msg.fromMe) return { stored: true, replied: false, reason: 'own message' };

  const result = { stored: true, replied: false, drafted: false, reason: '', classification };

  // ---- Slot Selection Handling (user replies "1", "2", "3" to book a meeting) ----
  if (!isGroup) {
    const slotReply = await handleSlotSelection({ msg, senderJid, senderName: msg.senderName, chatJid, llm, send, log });
    if (slotReply) {
      try {
        await send(chatJid, slotReply);
        db.saveAutoReplyLog({
          triggerMessageId: messageId,
          chatJid,
          senderJid,
          mode: mode,
          reason: 'slot_selection',
          replyText: slotReply,
          sent: 1,
          sentAt: Date.now()
        });
      } catch (err) {
        log?.(`   slot reply send failed: ${err.message}`);
      }
      result.replied = true;
      result.reason = 'slot_selected';
      return result;
    }
  }

  // ---- Meeting Request Handling (1:1 chats only; questions pass through to Q&A) ----
  if (!isGroup && activeConfig.secretary?.meeting?.enabled !== false) {
    const meetingReply = await handleMeetingRequest({
      msg,
      llm,
      send,
      log,
      senderJid,
      senderName: msg.senderName,
      chatJid,
      chatName: effectiveChatName
    });
    if (meetingReply) {
      try {
        await send(chatJid, meetingReply);
        db.saveAutoReplyLog({
          triggerMessageId: messageId,
          chatJid,
          senderJid,
          mode: mode,
          reason: 'meeting_request',
          replyText: meetingReply,
          sent: 1,
          sentAt: Date.now()
        });
      } catch (err) {
        log?.(`   meeting reply send failed: ${err.message}`);
      }
      result.replied = true;
      result.reason = 'meeting_request';
      return result;
    }
  }

  // ---- Q&A: /ask via question mark trigger in DM or group ----
  // (Handled by normal trigger flow below; /ask as a command is separate)

  // ---- Event extraction ----
  const extractionPromise = (async () => {
    try {
      const cfg = rules.extraction || {};
      if (cfg.enabled === false) return { skipped: 'extraction disabled' };
      if (!msg.text || msg.text.trim().length < (cfg.minChars ?? 12)) {
        return { skipped: 'too short' };
      }
      const events = await llm.extractEvents(msg.text, {
        ts: msg.ts,
        groupName: msg.groupName,
        senderName: msg.senderName
      });
      for (const e of events) {
        if (e.kind === 'meeting') {
          db.saveMeetingRequest({
            title: e.title,
            requestedBy: senderJid,
            chatJid,
            whenText: e.whenText,
            dueDate: e.dueDate,
            startAt: e.startAt ?? null,
            endAt: e.endAt ?? null,
            durationMin: e.durationMin ?? null,
            timezone: e.timezone ?? 'Asia/Kolkata',
            status: 'proposed',
            provider: 'none',
            notes: e.who ?? null
          });
        } else if (e.kind === 'task') {
          db.createTask({
            title: e.title,
            description: e.who ?? null,
            assignedTo: senderJid,
            createdBy: senderJid,
            chatJid,
            dueDate: e.dueDate,
            priority: 'medium'
          });
        }
      }
      if (events.length) log?.(`   extracted ${events.length} event(s): ${events.map((e) => e.kind + '/' + e.title).join('; ')}`);
      return { count: events.length };
    } catch (err) {
      log?.(`   event extraction failed: ${err.message}`);
      return { error: err.message };
    }
  })();

  // ---- Stale check ----
  if (Date.now() - (msg.ts || Date.now()) > STALE_MS) {
    result.reason = 'stale message (no reply)';
    await extractionPromise;
    return result;
  }

  // ---- Should reply check ----
  const decision = shouldReply({
    rules,
    msg: {
      ...msg,
      ownerNumber: activeConfig.owner_number || activeConfig.ownerNumber,
      classification,
      isAuthorized,
      isManaged,
      isExplicitlyAllowed
    },
    botJids,
    lastReplyTs: db.lastReplyAt(chatJid),
    repliesLastHour: db.repliesSince(chatJid, Date.now() - 3600 * 1000)
  });

  if (!decision.reply) {
    result.reason = decision.reason;
    await extractionPromise;
    return result;
  }

  // ---- Log mode: store only, never reply ----
  if (mode === 'log') {
    result.reason = `would reply (${decision.trigger}) but mode is log`;
    db.saveAutoReplyLog({
      triggerMessageId: messageId,
      chatJid,
      senderJid,
      mode: 'log',
      reason: `would reply (${decision.trigger}) but mode is log`,
      sent: 0
    });
    await extractionPromise;
    return result;
  }

  // ---- Draft mode: suggest reply to owner ----
  if (mode === 'draft') {
    try {
      const history = buildReplyHistory(chatJid, msg.text, messageId);
      const replyText = await llm.draftReply({
        persona: rules.persona,
        groupName: effectiveChatName,
        history,
        incoming: msg.text,
        senderName: msg.senderName,
        language: rules.language
      });

      db.saveAutoReplyLog({
        triggerMessageId: messageId,
        chatJid,
        senderJid,
        mode: 'draft',
        reason: `draft saved (${decision.trigger})`,
        replyText,
        sent: 0
      });

      result.drafted = true;
      result.reason = `draft saved (${decision.trigger})`;
      log?.(`\n--- DRAFT for "${effectiveChatName || chatJid}" ---\n${replyText}\n---`);

      const owner = activeConfig.owner_number || activeConfig.ownerNumber;
      if (owner && send) {
        await send(
          `${owner}@s.whatsapp.net`,
          `[DRAFT — ${effectiveChatName || 'DM'}]\nFrom ${msg.senderName || 'someone'} (${classification}): ${msg.text}\n\nProposed reply:\n${replyText}`
        ).catch(() => {});
      }
    } catch (err) {
      result.reason = `reply failed: ${err.message}`;
      log?.(`   reply failed: ${err.message}`);
    }

    await extractionPromise;
    return result;
  }

  // ---- Auto mode: reply directly ----
  if (mode === 'auto') {
    try {
      const history = buildReplyHistory(chatJid, msg.text, messageId);
      const replyText = await llm.draftReply({
        persona: rules.persona,
        groupName: effectiveChatName,
        history,
        incoming: msg.text,
        senderName: msg.senderName,
        language: rules.language
      });

      await send(chatJid, replyText, msg.raw);
      db.saveAutoReplyLog({
        triggerMessageId: messageId,
        chatJid,
        senderJid,
        mode: 'auto',
        reason: `replied (${decision.trigger})`,
        replyText,
        sent: 1,
        sentAt: Date.now()
      });

      result.replied = true;
      result.reason = `replied (${decision.trigger})`;
      log?.(`   -> replied: ${replyText.slice(0, 120)}`);
    } catch (err) {
      result.reason = `reply failed: ${err.message}`;
      log?.(`   reply failed: ${err.message}`);
    }

    await extractionPromise;
    return result;
  }

  await extractionPromise;
  return result;
}

/**
 * Handle a /ask question from a contact (returns { answer, attachments }).
 */
export async function handleAskDetailed({ question, senderJid, senderName, chatJid, fromMe = false, isAuthorized = false, ctx }) {
  const { llm, log, config: ctxConfig } = ctx;
  const activeConfig = ctxConfig || config;

  // Allowlist check
  if (!canAsk(senderJid, chatJid, { fromMe, isAuthorized, ownerNumber: activeConfig.owner_number || activeConfig.ownerNumber })) {
    return { answer: 'Sorry, you are not authorised to ask questions in this chat. Contact the owner to be added.', attachments: [] };
  }

  const scope = getAuthorizedScope(activeConfig);
  const allowedJids = scope.jids;

  if (Array.isArray(allowedJids) && allowedJids.length === 0) {
    return { answer: 'No chats or groups are authorized yet. Send `/chats` to view your chats and `/allow <number or name>` to grant me access.', attachments: [] };
  }

  // Detect if the user asked about a specific authorized chat/person by name
  const qLower = String(question || '').toLowerCase();
  const mentionedChats = scope.chats.filter((c) => {
    const label = (c.name || '').trim().toLowerCase();
    const num = c.jid.replace(/@.*$/, '');
    return (label.length >= 2 && qLower.includes(label)) || (num.length >= 7 && qLower.includes(num));
  });

  // Search FTS5 + recent + chat-targeted messages across authorized chats
  const hits = db.searchMessages(question, activeConfig.qa?.max_context_messages ?? 25, allowedJids);
  const recent = db.recentAcrossGroups(25, allowedJids);
  const targetedMsgs = mentionedChats.flatMap((c) => db.recentMessages(c.jid, 30));
  const events = db.listEvents({ limit: 25 }).filter((e) => !Array.isArray(allowedJids) || allowedJids.includes(e.chat_jid));
  const mediaHits = db.searchMedia(question, 10, allowedJids);
  const recentMedia = db.listMedia({ allowedChatJids: allowedJids, limit: 15 });
  const targetedMedia = mentionedChats.flatMap((c) => db.listMedia({ chatJid: c.jid, limit: 15 }));

  const seen = new Set();
  const merged = [];
  for (const m of [...targetedMsgs, ...hits, ...recent]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    merged.push(m);
  }
  merged.sort((a, b) => a.ts - b.ts);

  const seenMedia = new Set();
  const mergedMedia = [];
  for (const md of [...targetedMedia, ...mediaHits, ...recentMedia]) {
    if (seenMedia.has(md.id)) continue;
    seenMedia.add(md.id);
    mergedMedia.push(md);
  }

  if (!merged.length && !events.length && !mergedMedia.length) {
    return { answer: 'I have access to your authorized chats, but no messages or files have been stored from them yet. Once messages arrive, ask me anything!', attachments: [] };
  }

  // Fast-path: if the user typed a file/PDF name (or "open <filename>"), open it directly in chat
  const allAuthorizedMedia = db.listMedia({ allowedChatJids: allowedJids, limit: 200 });
  const qClean = String(question || '').trim().replace(/^["'`]+|["'`]+$/g, '');
  const actionMatch = qClean.match(/^(?:open|show|get|send|download|view|give\s+me|find)\s+(?:the\s+)?(?:file\s+|pdf\s+)?(.+)$/i);
  const candidate = (actionMatch ? actionMatch[1] : qClean).trim().replace(/^["'`]+|["'`]+$/g, '').toLowerCase();
  const hasFileExt = /\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip|rar|png|jpe?g|webp|gif|mp4|mp3|ogg|m4a)$/i.test(candidate);

  if (candidate.length >= 3 && allAuthorizedMedia.length > 0) {
    const directMatches = allAuthorizedMedia.filter((md) => {
      const fn = String(md.file_name || '').toLowerCase();
      const fnNoExt = fn.replace(/\.[^.]+$/, '');
      if (fn === candidate || fnNoExt === candidate) return true;
      if ((actionMatch || hasFileExt) && fn.includes(candidate)) return true;
      return false;
    }).slice(0, 5);

    if (directMatches.length > 0 && (actionMatch || hasFileExt || directMatches.some((m) => String(m.file_name || '').toLowerCase() === candidate))) {
      const attachments = directMatches.map((md) => ({
        id: md.id,
        file_name: md.file_name,
        mime_type: md.mime_type || 'application/octet-stream',
        file_size: md.file_size || 0,
        group_name: md.group_name || null,
        sender_name: md.sender_name || null,
        caption: md.caption || null,
        url: `/api/media/${md.id}/download`
      }));
      const answer = attachments.length === 1
        ? `Here is ${attachments[0].file_name}:`
        : `Found ${attachments.length} matching file(s):`;
      db.saveQaLog({
        question,
        answer,
        sourceMessages: { messageIds: [], mediaIds: attachments.map((a) => a.id) },
        ftsQuery: question,
        matchCount: attachments.length,
        answeredBy: 'media',
        chatJid,
        senderJid,
        ts: Date.now()
      });
      return { answer, attachments, directFileMatched: true };
    }
  }

  const chatSummaryLines = scope.chats.slice(0, 30).map((c) =>
    `- ${c.name || c.jid.replace(/@.*$/, '')} (${c.is_group ? 'group' : 'person'}, messages stored: ${c.message_count ?? 0})`
  );
  const eventLines = events.map((e) =>
    `[EVENT ${e.due_date || e.when_text || ''}] ${e.title}${e.notes ? ` (${e.notes})` : ''}`
  );
  const msgLines = merged.map((m) => {
    const dt = new Date(m.ts).toLocaleString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
    const chatLabel = m.group_name ? `[${m.group_name}] ` : '';
    const who = m.from_me ? 'YOU (Owner)' : (m.sender_name || m.sender_jid?.replace(/@.*$/, '') || 'unknown');
    return `[${dt}] ${chatLabel}${who}: ${m.text}`;
  });
  const mediaLines = mergedMedia.map((md) => {
    const date = new Date((md.created_at || 0) * 1000).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
    const chatLabel = md.group_name ? `[${md.group_name}] ` : '';
    return `[${date}] ${chatLabel}${md.sender_name || 'unknown'} sent file "${md.file_name}" (${md.mime_type || 'file'}, ${md.file_size || 0} bytes)${md.caption ? ` caption: ${md.caption}` : ''}`;
  });

  const context = [
    chatSummaryLines.length ? 'AUTHORIZED CHATS:\n' + chatSummaryLines.join('\n') : '',
    eventLines.length ? 'EVENTS:\n' + eventLines.join('\n') : '',
    mediaLines.length ? 'FILES / MEDIA:\n' + mediaLines.join('\n') : '',
    msgLines.length ? 'MESSAGES:\n' + msgLines.join('\n') : ''
  ].filter(Boolean).join('\n\n');

  try {
    const answer = await llm.answerQuestion({
      question,
      context,
      today: new Date().toISOString().slice(0, 10)
    });

    const isFileQuery = /\b(file|files|pdf|pdfs|docx|xlsx|pptx|document|documents|image|images|photo|photos|attachment|attachments|media|download)\b|\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip|png|jpe?g|webp|mp4|mp3)$/i.test(question);
    const answerLower = String(answer || '').toLowerCase();
    const matchedMedia = mergedMedia.filter((md) => {
      if (md.file_name && answerLower.includes(md.file_name.toLowerCase())) return true;
      if (isFileQuery) {
        return mediaHits.length > 0 ? mediaHits.some((h) => h.id === md.id) : true;
      }
      return false;
    }).slice(0, 10);

    const attachments = matchedMedia.map((md) => ({
      id: md.id,
      file_name: md.file_name,
      mime_type: md.mime_type || 'application/octet-stream',
      file_size: md.file_size || 0,
      group_name: md.group_name || null,
      sender_name: md.sender_name || null,
      caption: md.caption || null,
      drive_url: md.drive_url || null,
      url: `/api/media/${md.id}/download`
    }));

    db.saveQaLog({
      question,
      answer,
      sourceMessages: { messageIds: merged.map((m) => m.id), mediaIds: attachments.map((a) => a.id) },
      ftsQuery: question,
      matchCount: merged.length,
      answeredBy: 'llm',
      chatJid,
      senderJid,
      ts: Date.now()
    });

    return { answer, attachments };
  } catch (err) {
    log?.(`   /ask failed: ${err.message}`);
    // Graceful SQLite fallback when LLM is rate-limited or unreachable
    if (hits.length > 0 || mediaHits.length > 0) {
      const fallbackLines = [];
      for (const m of hits.slice(0, 6)) {
        const dt = new Date(m.ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
        const chatLabel = m.group_name ? `[${m.group_name}] ` : '';
        const who = m.from_me ? 'YOU' : (m.sender_name || 'unknown');
        fallbackLines.push(`• [${dt}] ${chatLabel}${who}: ${m.text}`);
      }
      for (const md of mediaHits.slice(0, 4)) {
        fallbackLines.push(`• [File] ${md.file_name}`);
      }
      return {
        answer: `*(LLM temporarily rate-limited — direct matches from database)*\n\n${fallbackLines.join('\n')}`,
        attachments: []
      };
    }
    if (fromMe || senderJid === 'dashboard@owner' || isOwner(senderJid, fromMe, activeConfig.owner_number || activeConfig.ownerNumber)) {
      return { answer: `Sorry, I could not answer that question right now.\nError: ${err.message}`, attachments: [] };
    }
    return { answer: 'Sorry, I could not answer that question right now.', attachments: [] };
  }
}

/**
 * Handle a /ask question from a contact.
 * Returns the answer text or null if not allowed.
 */
export async function handleAsk(params) {
  const res = await handleAskDetailed(params);
  return res.answer;
}

export { getTodaysMeetings };
