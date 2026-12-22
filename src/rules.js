import { jidNormalizedUser } from '@whiskeysockets/baileys';

export function inQuietHours(quiet, now = new Date()) {
  if (!quiet || !quiet.start || !quiet.end) return false;
  const toMin = (s) => {
    const [h, m] = String(s).split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = toMin(quiet.start);
  const end = toMin(quiet.end);
  if (start === end) return false;
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

function sameJid(a, b) {
  if (!a || !b) return false;
  try { return jidNormalizedUser(a).split('@')[0] === jidNormalizedUser(b).split('@')[0]; }
  catch { return a.split('@')[0] === b.split('@')[0]; }
}

export function groupAllowed(guards, msg) {
  if (msg?.isAuthorized || msg?.isManaged) return true;
  const list = guards?.allowedGroups ?? ['all'];
  if (!Array.isArray(list) || list.length === 0) return false;
  if (list.includes('all') || list.includes('*')) return true;
  return list.some((entry) => {
    const e = String(entry).trim();
    return e === msg.groupJid || e.toLowerCase() === String(msg.groupName || '').toLowerCase();
  });
}

export function detectTrigger({ triggers = {}, msg, botJids = [] }) {
  if (!msg.isGroup && triggers.directMessage) return 'direct-message';
  if (msg.isGroup && triggers.mention) {
    const mentioned = msg.mentioned || [];
    if (mentioned.some((j) => botJids.some((b) => sameJid(j, b)))) return 'mention';
    const text = (msg.text || '').toLowerCase();
    if (/\b(bot|agent|assistant)\b/.test(text) && mentioned.length > 0) return 'mention';
  }
  if (triggers.questionMark && /[?？]\s*$/.test((msg.text || '').trim())) return 'question-mark';
  if (Array.isArray(triggers.keywords) && triggers.keywords.length) {
    const text = (msg.text || '').toLowerCase();
    const hit = triggers.keywords.find((k) => k && text.includes(String(k).toLowerCase()));
    if (hit) return `keyword:${hit}`;
  }
  return null;
}

/**
 * Decide whether the bot should reply to this message.
 * Returns { reply: boolean, reason: string, trigger?: string }
 */
export function shouldReply({ rules, msg, botJids = [], lastReplyTs = null, repliesLastHour = 0, now = new Date() }) {
  const guards = rules.guards || {};
  const triggers = rules.triggers || {};

  if (msg.fromMe) return { reply: false, reason: 'own message' };
  if (!msg.text || msg.text.trim().length < (guards.minChars ?? 1)) {
    return { reply: false, reason: 'too short or empty' };
  }
  if (msg.isGroup && !groupAllowed(guards, msg)) return { reply: false, reason: 'group not allowed' };
  if ((guards.blockedSenders || []).some((s) => sameJid(s, msg.senderJid))) {
    return { reply: false, reason: 'sender blocked' };
  }
  if (!msg.isGroup && guards.ownerOnlyDm && !msg.isExplicitlyAllowed && msg.ownerNumber && !String(msg.senderJid || '').startsWith(msg.ownerNumber)) {
    return { reply: false, reason: 'DM from non-owner' };
  }
  if (guards.skipForwarded && msg.forwarded) return { reply: false, reason: 'forwarded message' };
  if (inQuietHours(guards.quietHours, now)) return { reply: false, reason: 'quiet hours' };

  const cooldownMs = (guards.cooldownSecondsPerGroup ?? 0) * 1000;
  if (cooldownMs && lastReplyTs && Date.now() - lastReplyTs < cooldownMs) {
    return { reply: false, reason: `cooldown (${Math.round((cooldownMs - (Date.now() - lastReplyTs)) / 1000)}s left)` };
  }
  if (guards.maxRepliesPerHour && repliesLastHour >= guards.maxRepliesPerHour) {
    return { reply: false, reason: 'hourly reply cap reached' };
  }

  const trigger = detectTrigger({ triggers, msg, botJids });
  if (!trigger) return { reply: false, reason: 'no trigger matched' };
  return { reply: true, reason: `triggered by ${trigger}`, trigger };
}
