import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-agent-test-'));
process.env.WA_ROOT_DIR = tmp;
process.env.WA_ENV_PATH = path.join(tmp, '.env');
process.env.DATA_DIR = tmp;
process.env.BOT_MODE = '';
process.env.LLM_API_KEY = '';
process.env.OWNER_NUMBER = '';

const { config } = await import('../src/config.js');
const db = await import('../src/db.js');
const { shouldReply, inQuietHours } = await import('../src/rules.js');
const { normalizeMessage } = await import('../src/whatsapp.js');
const { handleMessage, handleAskDetailed } = await import('../src/pipeline.js');
const { createDashboardServer } = await import('../src/dashboard.js');
const { createDriveSync } = await import('../src/drive.js');
const { createLlm } = await import('../src/llm.js');

const GROUP = '120363000000000001@g.us';
const BOT = '919111111111@s.whatsapp.net';
const OWNER = '919999999999';

const rules = JSON.parse(JSON.stringify(config.rules));
rules.guards.quietHours = { start: '00:00', end: '00:00' }; // disable for determinism
rules.guards.cooldownSecondsPerGroup = 0;

// Authorize all chats for testing (both config and rules copies)
config.allowed_groups = ['all'];
config.rules.guards.allowedGroups = ['all'];
rules.guards.allowedGroups = ['all'];

let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};
const testAsync = async (name, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
};

db.openDb();
console.log('\nstorage');
test('message is stored once and de-duplicated', () => {
  const m = { waId: 'w1', groupJid: GROUP, groupName: 'Test Group', senderJid: '919888888888@s.whatsapp.net', senderName: 'Sunita', ts: Date.now(), text: 'Kal 5 baje club house me meeting hai', kind: 'text', fromMe: false };
  const result = db.saveMessage(m);
  assert.ok(result && result.id > 0, 'expected an id');
  const dup = db.saveMessage(m);
  assert.ok(!dup || dup.isDuplicate, 'duplicate should not insert');
});

test('full-text search finds the message', () => {
  const rows = db.searchMessages('meeting club house');
  assert.ok(rows.length >= 1, 'expected a hit');
  assert.match(rows[0].text, /meeting/i);
});

test('events are stored and listed', () => {
  db.saveEvent({ kind: 'meeting', title: 'Society meeting at 5pm', groupJid: GROUP, groupName: 'Test Group', ts: Date.now(), amount: 500 });
  const rows = db.listEvents({ limit: 10 });
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].kind, 'meeting');
});

console.log('\nquiet hours');
test('02:00 is inside 23:00-07:00', () => {
  const at2am = new Date(); at2am.setHours(2, 0, 0, 0);
  assert.strictEqual(inQuietHours({ start: '23:00', end: '07:00' }, at2am), true);
});
test('12:00 is outside 23:00-07:00', () => {
  const noon = new Date(); noon.setHours(12, 0, 0, 0);
  assert.strictEqual(inQuietHours({ start: '23:00', end: '07:00' }, noon), false);
});

console.log('\nreply rules');
const baseMsg = { groupJid: GROUP, groupName: 'Test Group', senderJid: '919888888888@s.whatsapp.net', senderName: 'Sunita', ts: Date.now(), isGroup: true, fromMe: false, mentioned: [], forwarded: false };

test('plain chatter gets no reply', () => {
  const d = shouldReply({ rules, msg: { ...baseMsg, text: 'ok done bhai' }, botJids: [BOT] });
  assert.strictEqual(d.reply, false);
  assert.strictEqual(d.reason, 'no trigger matched');
});

test('a question gets a reply', () => {
  const d = shouldReply({ rules, msg: { ...baseMsg, text: 'Meeting kab hai?' }, botJids: [BOT] });
  assert.strictEqual(d.reply, true);
  assert.strictEqual(d.trigger, 'question-mark');
});

test('a mention gets a reply', () => {
  const d = shouldReply({ rules, msg: { ...baseMsg, text: 'ye check kar lo', mentioned: [BOT] }, botJids: [BOT] });
  assert.strictEqual(d.reply, true);
  assert.strictEqual(d.trigger, 'mention');
});

test('cooldown blocks a second reply', () => {
  const strict = JSON.parse(JSON.stringify(rules));
  strict.guards.cooldownSecondsPerGroup = 120;
  const d = shouldReply({ rules: strict, msg: { ...baseMsg, text: 'Aur kab?' }, botJids: [BOT], lastReplyTs: Date.now() });
  assert.strictEqual(d.reply, false);
  assert.match(d.reason, /cooldown/);
});

test('group not in allowlist is ignored', () => {
  const strict = JSON.parse(JSON.stringify(rules));
  strict.guards.allowedGroups = ['Family Only'];
  const d = shouldReply({ rules: strict, msg: { ...baseMsg, text: 'Meeting kab hai?' }, botJids: [BOT] });
  assert.strictEqual(d.reply, false);
  assert.strictEqual(d.reason, 'group not allowed');
});

test('hourly cap is respected', () => {
  const d = shouldReply({ rules, msg: { ...baseMsg, text: 'Meeting kab hai?' }, botJids: [BOT], repliesLastHour: 20 });
  assert.strictEqual(d.reply, false);
  assert.strictEqual(d.reason, 'hourly reply cap reached');
});

console.log('\nmessage parsing');
test('group message is parsed correctly', () => {
  const raw = {
    key: { id: 'abc', remoteJid: GROUP, participant: '919888888888@s.whatsapp.net', fromMe: false },
    message: { extendedTextMessage: { text: 'Quotation bhej dena', contextInfo: { mentionedJid: [BOT] } } },
    pushName: 'Sunita',
    messageTimestamp: Math.floor(Date.now() / 1000)
  };
  const m = normalizeMessage(raw);
  assert.strictEqual(m.text, 'Quotation bhej dena');
  assert.strictEqual(m.isGroup, true);
  assert.strictEqual(m.senderJid, '919888888888@s.whatsapp.net');
  assert.deepStrictEqual(m.mentioned, [BOT]);
});

console.log('\npipeline');
const fakeLlm = {
  async extractEvents() { return [{ kind: 'meeting', title: 'Meeting at 5pm', whenText: 'kal 5 baje' }]; },
  async draftReply() { return 'Haan, kal shaam 5 baje club house me.'; },
  async answerQuestion() { return 'stub'; }
};

await testAsync('log mode stores and extracts but never sends', async () => {
  const sent = [];
  const ctx = { llm: fakeLlm, config: { ...config, mode: 'log', rules, ownerNumber: OWNER }, botJids: [BOT], send: async (j, t) => sent.push({ j, t }) };
  const res = await handleMessage(ctx, { ...baseMsg, waId: 'log-1', text: 'Kal 5 baje meeting hai?' });
  assert.strictEqual(res.stored, true);
  assert.strictEqual(res.replied, false);
  assert.strictEqual(sent.length, 0);
});

await testAsync('draft mode sends the suggestion to the owner only', async () => {
  const sent = [];
  const ctx = { llm: fakeLlm, config: { ...config, mode: 'draft', rules, ownerNumber: OWNER }, botJids: [BOT], send: async (j, t) => sent.push({ j, t }) };
  const res = await handleMessage(ctx, { ...baseMsg, waId: 'draft-1', text: 'Meeting kab hai?' });
  assert.strictEqual(res.drafted, true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].j, `${OWNER}@s.whatsapp.net`);
  assert.match(sent[0].t, /DRAFT/);
});

await testAsync('auto mode replies in the group', async () => {
  const sent = [];
  const ctx = { llm: fakeLlm, config: { ...config, mode: 'auto', rules, ownerNumber: OWNER }, botJids: [BOT], send: async (j, t) => sent.push({ j, t }) };
  const res = await handleMessage(ctx, { ...baseMsg, waId: 'auto-1', text: 'Meeting kab hai?' });
  assert.strictEqual(res.replied, true);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].j, GROUP);
  assert.match(sent[0].t, /5 baje/);
});

await testAsync('stale message is stored but not answered', async () => {
  const sent = [];
  const ctx = { llm: fakeLlm, config: { ...config, mode: 'auto', rules, ownerNumber: OWNER }, botJids: [BOT], send: async (j, t) => sent.push({ j, t }) };
  const res = await handleMessage(ctx, { ...baseMsg, waId: 'old-1', text: 'Meeting kab hai?', ts: Date.now() - 60 * 60 * 1000 });
  assert.strictEqual(res.stored, true);
  assert.strictEqual(res.replied, false);
  assert.match(res.reason, /stale/);
  assert.strictEqual(sent.length, 0);
});

console.log('\nselective storage, media & Q&A');
test('config.llm exposes apiKey, baseUrl, and timeoutMs', () => {
  assert.ok('apiKey' in config.llm);
  assert.ok(config.llm.baseUrl);
  assert.ok(config.llm.timeoutMs > 0);
});

test('normalizeMessage detects media inside wrapped document messages', () => {
  const rawDoc = {
    key: { id: 'doc1', remoteJid: '919777777777@s.whatsapp.net', fromMe: false },
    message: {
      documentWithCaptionMessage: {
        message: {
          documentMessage: { fileName: 'invoice.pdf', mimetype: 'application/pdf', caption: 'Here is the invoice' }
        }
      }
    },
    pushName: 'Rahul',
    messageTimestamp: Math.floor(Date.now() / 1000)
  };
  const m = normalizeMessage(rawDoc);
  assert.strictEqual(m.hasMedia, true);
  assert.strictEqual(m.kind, 'documentMessage');
  assert.strictEqual(m.text, 'Here is the invoice');
});

await testAsync('unselected chat is not stored and media is not downloaded', async () => {
  const sent = [];
  let mediaDownloaded = 0;
  const selectiveCfg = { ...config, mode: 'auto', allowed_groups: [], rules: { ...rules, guards: { ...rules.guards, allowedGroups: [] } } };
  const ctx = {
    llm: fakeLlm,
    config: selectiveCfg,
    botJids: [BOT],
    downloadMedia: async () => { mediaDownloaded += 1; return true; },
    send: async (j, t) => sent.push({ j, t })
  };
  const res = await handleMessage(ctx, {
    waId: 'unauth-1',
    groupJid: '919666666666@s.whatsapp.net',
    senderJid: '919666666666@s.whatsapp.net',
    senderName: 'Stranger',
    ts: Date.now(),
    text: 'Hello?',
    kind: 'imageMessage',
    hasMedia: true,
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(res.stored, false);
  assert.strictEqual(res.reason, 'chat not authorized');
  assert.strictEqual(mediaDownloaded, 0);
  assert.strictEqual(sent.length, 0);
});

await testAsync('owner /allow authorizes a person chat, stores media, and /ask replies', async () => {
  const sent = [];
  const personJid = '919555555555@s.whatsapp.net';
  const selectiveCfg = { ...config, mode: 'auto', allowed_groups: [], owner_number: OWNER, rules: { ...rules, guards: { ...rules.guards, allowedGroups: [] } } };
  const mediaFile = path.join(tmp, 'sample-doc.pdf');
  fs.writeFileSync(mediaFile, 'PDF-DATA');

  const ctx = {
    llm: {
      ...fakeLlm,
      async answerQuestion({ question, context }) {
        assert.match(context, /sample-doc\.pdf/);
        assert.match(context, /Project budget is 50k/);
        return `Answer for "${question}": budget is 50k and sample-doc.pdf was shared.`;
      }
    },
    config: selectiveCfg,
    botJids: [BOT],
    downloadMedia: async (msg) => {
      if (!msg.hasMedia) return false;
      msg.mediaFilePath = mediaFile;
      msg.mediaFileName = 'sample-doc.pdf';
      msg.mediaMimeType = 'application/pdf';
      msg.mediaFileSize = 8;
      return true;
    },
    send: async (j, t) => sent.push({ j, t })
  };

  // Owner authorizes the person by phone number
  const allowRes = await handleMessage(ctx, {
    waId: 'cmd-allow-1',
    groupJid: `${OWNER}@s.whatsapp.net`,
    senderJid: `${OWNER}@s.whatsapp.net`,
    senderName: 'Owner',
    ts: Date.now(),
    text: '/allow 919555555555',
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
  assert.match(allowRes.reason, /command: allow/);
  assert.match(sent[0].t, /Storage authorized/);

  // Person sends text and a document
  const msgRes = await handleMessage(ctx, {
    waId: 'sel-text-1',
    groupJid: personJid,
    senderJid: personJid,
    senderName: 'Client',
    ts: Date.now(),
    text: 'Project budget is 50k',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(msgRes.stored, true);

  const docRes = await handleMessage(ctx, {
    waId: 'sel-doc-1',
    groupJid: personJid,
    senderJid: personJid,
    senderName: 'Client',
    ts: Date.now(),
    text: '',
    kind: 'documentMessage',
    hasMedia: true,
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(docRes.stored, true);
  assert.ok(db.listMedia({ chatJid: personJid }).some((m) => m.file_name === 'sample-doc.pdf'));

  // Person asks a question via /ask and gets a reply from stored data
  const askRes = await handleMessage(ctx, {
    waId: 'sel-ask-1',
    groupJid: personJid,
    senderJid: personJid,
    senderName: 'Client',
    ts: Date.now(),
    text: '/ask what is the budget and file?',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(askRes.replied, true);
  assert.ok(sent.some((s) => s.j === personJid && /50k/.test(s.t) && /sample-doc\.pdf/.test(s.t)));
});

await testAsync('self-chat ("Message Yourself") grants access via /chats + /allow <index> and answers natural questions from DB', async () => {
  const sent = [];
  const familyGroup = '120363000000000099@g.us';
  const unauthGroup = '120363000000000088@g.us';
  const selectiveCfg = { ...config, mode: 'log', allowed_groups: [], owner_number: '', rules: { ...rules, mode: 'log', guards: { ...rules.guards, allowedGroups: [] } } };

  // Seed discovered group metadata (without storing messages)
  db.upsertChat({ jid: familyGroup, name: 'Family Chat', is_group: 1 });
  db.upsertChat({ jid: unauthGroup, name: 'Random Spam Group', is_group: 1 });

  const ctx = {
    llm: {
      ...fakeLlm,
      async answerQuestion({ question, context }) {
        assert.match(context, /AUTHORIZED CHATS:/);
        assert.match(context, /Dinner at 8pm/);
        assert.ok(!/Secret spam/.test(context), 'unauthorized chat must never appear in Q&A context');
        return `From DB for "${question}": Dinner at 8pm in Family Chat.`;
      }
    },
    config: selectiveCfg,
    botJids: [BOT],
    send: async (j, t) => sent.push({ j, t })
  };

  // User opens "Message Yourself" (self-chat) and runs /chats
  const listRes = await handleMessage(ctx, {
    waId: 'self-cmd-1',
    groupJid: BOT,
    senderJid: BOT,
    senderName: 'Me',
    ts: Date.now(),
    text: '/chats',
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
  assert.match(listRes.reason, /command: chats/);
  const chatsReply = sent[sent.length - 1].t;
  assert.match(chatsReply, /Family Chat/);

  // Find Family Chat's number in /chats list and grant access
  const match = chatsReply.match(/(\d+)\.\s+[⬜✅]\s+Family Chat/);
  assert.ok(match, 'Family Chat should be numbered in /chats output');
  const familyNum = match[1];

  await handleMessage(ctx, {
    waId: 'self-cmd-2',
    groupJid: BOT,
    senderJid: BOT,
    senderName: 'Me',
    ts: Date.now(),
    text: `/allow ${familyNum}`,
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
  assert.match(sent[sent.length - 1].t, /Storage authorized for: Family Chat/);

  // Messages arrive in both groups — only Family Chat is stored
  const r1 = await handleMessage(ctx, {
    waId: 'fam-msg-1',
    groupJid: familyGroup,
    groupName: 'Family Chat',
    senderJid: '919444444444@s.whatsapp.net',
    senderName: 'Mom',
    ts: Date.now(),
    text: 'Dinner at 8pm tonight',
    kind: 'conversation',
    isGroup: true,
    fromMe: false
  });
  assert.strictEqual(r1.stored, true);
  assert.strictEqual(r1.replied, false, 'log mode stays silent in groups');

  const r2 = await handleMessage(ctx, {
    waId: 'spam-msg-1',
    groupJid: unauthGroup,
    groupName: 'Random Spam Group',
    senderJid: '919333333333@s.whatsapp.net',
    senderName: 'Spammer',
    ts: Date.now(),
    text: 'Secret spam message',
    kind: 'conversation',
    isGroup: true,
    fromMe: false
  });
  assert.strictEqual(r2.stored, false);

  // User chats naturally (no /ask) in self-chat asking about Family Chat
  const qaRes = await handleMessage(ctx, {
    waId: 'self-qa-1',
    groupJid: BOT,
    senderJid: BOT,
    senderName: 'Me',
    ts: Date.now(),
    text: 'Give me details of Family Chat',
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
  assert.strictEqual(qaRes.stored, false, 'self-chat Q&A should not pollute message archive');
  assert.strictEqual(qaRes.replied, true);
  assert.match(sent[sent.length - 1].t, /Dinner at 8pm/);

  // Revoke access by name with /deny and verify Family Chat is excluded from Q&A
  await handleMessage(ctx, {
    waId: 'self-cmd-3',
    groupJid: BOT,
    senderJid: BOT,
    senderName: 'Me',
    ts: Date.now(),
    text: '/deny Family Chat',
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
  assert.match(sent[sent.length - 1].t, /Storage denied for: Family Chat/);

  // Ask again — Family Chat's messages must no longer be accessible
  const afterDenyCtx = {
    ...ctx,
    llm: {
      ...fakeLlm,
      async answerQuestion({ context }) {
        assert.ok(!/Dinner at 8pm/.test(context), 'revoked chat must not appear in Q&A context');
        return 'Nothing found.';
      }
    }
  };
  await handleMessage(afterDenyCtx, {
    waId: 'self-qa-2',
    groupJid: BOT,
    senderJid: BOT,
    senderName: 'Me',
    ts: Date.now(),
    text: 'What about dinner?',
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
});

await testAsync('2-number setup: OWNER_NUMBER messaging separate bot number (even via @lid + remoteJidAlt) acts as direct owner chat', async () => {
  const sent = [];
  const ownerNum = '919123456789';
  const ownerLid = '555666777888@lid';
  const selectiveCfg = { ...config, mode: 'log', allowed_groups: [], owner_number: ownerNum, rules: { ...rules, mode: 'log', guards: { ...rules.guards, allowedGroups: [] } } };

  // Test normalizeMessage resolves @lid via remoteJidAlt
  const normalized = normalizeMessage({
    key: { id: 'lid-msg-1', remoteJid: ownerLid, remoteJidAlt: `${ownerNum}@s.whatsapp.net`, fromMe: false },
    message: { conversation: 'Hi bot' },
    pushName: 'Owner',
    messageTimestamp: Math.floor(Date.now() / 1000)
  });
  assert.strictEqual(normalized.senderJid, `${ownerNum}@s.whatsapp.net`);
  assert.strictEqual(normalized.groupJid, ownerLid);

  const ctx = {
    llm: fakeLlm,
    config: selectiveCfg,
    botJids: [BOT],
    send: async (j, t) => sent.push({ j, t })
  };

  // Owner sends greeting to bot's separate number -> gets direct reply
  const greetRes = await handleMessage(ctx, normalized);
  assert.strictEqual(greetRes.replied, true);
  assert.strictEqual(sent[0].j, ownerLid);
  assert.match(sent[0].t, /WhatsApp AI Assistant/);

  // Owner runs /chats from their separate phone
  const chatsRes = await handleMessage(ctx, {
    waId: 'lid-cmd-1',
    groupJid: ownerLid,
    senderJid: normalized.senderJid,
    senderAltJid: normalized.senderAltJid,
    senderName: 'Owner',
    ts: Date.now(),
    text: '/chats',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.match(chatsRes.reason, /command: chats/);
  assert.strictEqual(sent.length, 2);

  // Owner sends a saved PDF filename directly on WhatsApp (no dashboard) -> bot sends the actual document
  const fileReqRes = await handleMessage(ctx, {
    waId: 'lid-file-1',
    groupJid: ownerLid,
    senderJid: normalized.senderJid,
    senderAltJid: normalized.senderAltJid,
    senderName: 'Owner',
    ts: Date.now(),
    text: 'sample-doc.pdf',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(fileReqRes.replied, true);
  assert.ok(sent.some((s) => s.j === ownerLid && typeof s.t === 'object' && s.t.document?.fileName === 'sample-doc.pdf'), 'expected actual PDF document sent over WhatsApp');

  // Owner sends "show photo" when an image is stored -> matches image/* and sends it
  const imgFile = path.join(tmp, 'image-demo.jpg');
  fs.writeFileSync(imgFile, 'JPG-DATA');
  const imgGroup = '120363000000000778@g.us';
  db.upsertChat({ jid: imgGroup, name: 'Photo Group', is_group: 1, managed: 1 });
  db.saveMessage({
    waId: 'img-group-1',
    groupJid: imgGroup,
    senderJid: '919888777666@s.whatsapp.net',
    senderName: 'Anita',
    ts: Date.now(),
    text: 'Office whiteboard',
    kind: 'imageMessage',
    mediaFilePath: imgFile,
    mediaFileName: 'image-demo.jpg',
    mediaMimeType: 'image/jpeg',
    mediaFileSize: 8,
    isGroup: true,
    fromMe: false
  });
  const imgReqRes = await handleMessage(ctx, {
    waId: 'lid-img-1',
    groupJid: ownerLid,
    senderJid: normalized.senderJid,
    senderAltJid: normalized.senderAltJid,
    senderName: 'Owner',
    ts: Date.now(),
    text: 'show photo',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(imgReqRes.replied, true);
  assert.ok(sent.some((s) => s.j === ownerLid && typeof s.t === 'object' && s.t.document?.fileName === 'image-demo.jpg'), 'expected image attachment sent over WhatsApp');

  // Owner sends an image with caption directly to bot -> saved in media (not hijacked as Q&A)
  const directImgFile = path.join(tmp, 'direct-photo.jpg');
  fs.writeFileSync(directImgFile, 'JPG-DIRECT');
  const directImgRes = await handleMessage(
    {
      ...ctx,
      downloadMedia: async (m) => {
        m.mediaFilePath = directImgFile;
        m.mediaFileName = 'direct-photo.jpg';
        m.mediaMimeType = 'image/jpeg';
        m.mediaFileSize = 10;
        return true;
      }
    },
    {
      waId: 'lid-direct-img-1',
      groupJid: ownerLid,
      senderJid: normalized.senderJid,
      senderAltJid: normalized.senderAltJid,
      senderName: 'Owner',
      ts: Date.now(),
      text: 'Save this photo',
      kind: 'imageMessage',
      hasMedia: true,
      isGroup: false,
      fromMe: false
    }
  );
  assert.strictEqual(directImgRes.stored, true);
  assert.ok(db.listMedia().some((m) => m.file_name === 'direct-photo.jpg'));

  // 10-digit OWNER_NUMBER without country code still matches 91-prefixed WhatsApp sender
  const tenDigitCtx = { ...ctx, config: { ...selectiveCfg, owner_number: '9123456789' } };
  const tenDigitRes = await handleMessage(tenDigitCtx, {
    waId: 'ten-digit-owner-1',
    groupJid: ownerLid,
    senderJid: `${ownerNum}@s.whatsapp.net`,
    senderName: 'Owner',
    ts: Date.now(),
    text: '/chats',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.match(tenDigitRes.reason, /command: chats/);
});

console.log('\ndashboard');
await testAsync('dashboard shows chats/groups, toggles access, answers Q&A, and downloads media', async () => {
  const dashGroup = '120363000000000777@g.us';
  db.upsertChat({ jid: dashGroup, name: 'Office Updates', is_group: 1 });
  const dashCfg = { ...config, mode: 'log', allowed_groups: [], owner_number: '', rules: { ...rules, mode: 'log', guards: { ...rules.guards, allowedGroups: [] } } };
  const ctx = {
    llm: {
      ...fakeLlm,
      async answerQuestion({ question, context }) {
        assert.match(context, /Office Updates/);
        assert.match(context, /Release is on Friday/);
        return `Dashboard answer for "${question}": Release is on Friday.`;
      }
    },
    config: dashCfg,
    botJids: [BOT],
    send: async () => { }
  };

  const server = createDashboardServer({
    ctx,
    getState: () => ({ state: 'connected', phone: '919000011111', detail: 'Connected as 919000011111' })
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // HTML root loads
    const htmlRes = await fetch(`${base}/`);
    assert.strictEqual(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /WhatsApp AI Agent/);

    // Status reflects connected phone
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.strictEqual(status.whatsapp.state, 'connected');
    assert.strictEqual(status.whatsapp.phone, '919000011111');

    // Grant access to Office Updates via dashboard API
    const grantRes = await (await fetch(`${base}/api/chats/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid: dashGroup, managed: true })
    })).json();
    assert.strictEqual(grantRes.ok, true);

    // Store a message in the newly granted group
    const msgRes = await handleMessage(ctx, {
      waId: 'dash-msg-1',
      groupJid: dashGroup,
      groupName: 'Office Updates',
      senderJid: '919888777666@s.whatsapp.net',
      senderName: 'Anita',
      ts: Date.now(),
      text: 'Release is on Friday',
      kind: 'conversation',
      isGroup: true,
      fromMe: false
    });
    assert.strictEqual(msgRes.stored, true);

    // Chats list shows Office Updates as authorized with 1 stored message
    const chatsData = await (await fetch(`${base}/api/chats`)).json();
    const office = chatsData.chats.find((c) => c.jid === dashGroup);
    assert.ok(office);
    assert.strictEqual(office.authorized, true);
    assert.strictEqual(office.message_count, 1);

    // Ask bot a question from dashboard
    const askData = await (await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'When is the release in Office Updates?' })
    })).json();
    assert.match(askData.answer, /Release is on Friday/);

    // Ask a normal project question ("update of hr project") -> must NOT attach unrelated pptx/docx files
    const pptxFile = path.join(tmp, 'Product_Presentation.pptx');
    fs.writeFileSync(pptxFile, 'PPTX-DATA');
    const pptxMsgId = db.saveMessage({
      waId: 'dash-pptx-1',
      groupJid: dashGroup,
      senderJid: '919888777666@s.whatsapp.net',
      senderName: 'Anita',
      ts: Date.now(),
      text: '',
      kind: 'documentMessage',
      mediaFilePath: pptxFile,
      mediaFileName: 'Product_Presentation.pptx',
      mediaMimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      mediaFileSize: 9,
      isGroup: true,
      fromMe: false
    }).id;
    assert.ok(pptxMsgId > 0);
    const hrAskData = await (await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'update of hr project' })
    })).json();
    assert.strictEqual(hrAskData.attachments.length, 0, 'normal text question should not attach unrelated pptx/docx');

    // Ask for files ("list file") -> returns direct downloadable attachments in chat response and /api/qa
    const fileAskData = await (await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'list file' })
    })).json();
    assert.ok(Array.isArray(fileAskData.attachments) && fileAskData.attachments.length >= 1, 'expected direct file attachments');
    assert.match(fileAskData.attachments[0].url, /^\/api\/media\/\d+\/download$/);

    // Ask directly by PDF filename (e.g. "sample-doc.pdf" or "open sample-doc") -> opens directly without needing LLM
    const byNameData = await (await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'sample-doc.pdf' })
    })).json();
    assert.strictEqual(byNameData.attachments.length, 1);
    assert.strictEqual(byNameData.attachments[0].file_name, 'sample-doc.pdf');

    const byActionData = await (await fetch(`${base}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'open sample-doc' })
    })).json();
    assert.strictEqual(byActionData.attachments.length, 1);
    assert.strictEqual(byActionData.attachments[0].file_name, 'sample-doc.pdf');

    const qaHist = await (await fetch(`${base}/api/qa`)).json();
    const lastQa = qaHist.items[qaHist.items.length - 1];
    assert.ok(Array.isArray(lastQa.attachments) && lastQa.attachments.length >= 1, 'expected attachments persisted in /api/qa');

    // Media endpoint lists previously stored sample-doc.pdf and downloads it (inline & attachment)
    const mediaData = await (await fetch(`${base}/api/media`)).json();
    assert.ok(mediaData.items.length >= 1);
    const dlRes = await fetch(`${base}/api/media/${mediaData.items[0].id}/download`);
    assert.strictEqual(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') || '', /^inline;/);
    const dlAttachRes = await fetch(`${base}/api/media/${mediaData.items[0].id}/download?download=1`);
    assert.strictEqual(dlAttachRes.status, 200);
    assert.match(dlAttachRes.headers.get('content-disposition') || '', /^attachment;/);

    // Settings API reads and updates runtime config without exposing raw key
    const getSet = await (await fetch(`${base}/api/settings`)).json();
    assert.strictEqual(typeof getSet.hasApiKey, 'boolean');
    const postSet = await (await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ llmModel: 'openai/gpt-oss-20b', botMode: 'log' })
    })).json();
    assert.strictEqual(postSet.ok, true);
    assert.strictEqual(postSet.llmModel, 'openai/gpt-oss-20b');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await testAsync('placeholder message does not block subsequent PDF/DOCX delivery with the same waId', async () => {
  const grp = '120363000000000654@g.us';
  db.upsertChat({ jid: grp, name: 'Docs Group', is_group: 1, managed: 1 });
  const docxFile = path.join(tmp, 'spec.docx');
  fs.writeFileSync(docxFile, 'DOCX-DATA');

  const ctx = {
    llm: fakeLlm,
    config: { ...config, mode: 'log', allowed_groups: [], rules: { ...rules, mode: 'log', guards: { ...rules.guards, allowedGroups: [] } } },
    botJids: [BOT],
    downloadMedia: async (msg) => {
      if (!msg.hasMedia) return false;
      msg.mediaFilePath = docxFile;
      msg.mediaFileName = 'spec.docx';
      msg.mediaMimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      msg.mediaFileSize = 9;
      return true;
    },
    send: async () => { }
  };

  // 1) Empty placeholder arrives first -> should not be stored
  const ph = await handleMessage(ctx, {
    waId: 'retry-doc-1',
    groupJid: grp,
    groupName: 'Docs Group',
    senderJid: '919777666555@s.whatsapp.net',
    senderName: 'Sender',
    ts: Date.now(),
    text: '',
    kind: 'secretEncryptedMessage',
    hasMedia: false,
    isGroup: true,
    fromMe: false
  });
  assert.strictEqual(ph.stored, false);
  assert.strictEqual(ph.reason, 'placeholder message');

  // 2) Real DOCX arrives with the same waId -> stored in messages + media
  const real = await handleMessage(ctx, {
    waId: 'retry-doc-1',
    groupJid: grp,
    groupName: 'Docs Group',
    senderJid: '919777666555@s.whatsapp.net',
    senderName: 'Sender',
    ts: Date.now(),
    text: 'Please review spec.docx',
    kind: 'documentMessage',
    hasMedia: true,
    isGroup: true,
    fromMe: false
  });
  assert.strictEqual(real.stored, true);
  assert.ok(db.listMedia({ chatJid: grp }).some((m) => m.file_name === 'spec.docx'));

  // 3) Even if an old placeholder row already existed in DB, saveMessage upgrades it & saves media
  const legacyPhId = db.saveMessage({
    waId: 'retry-pdf-2',
    groupJid: grp,
    senderJid: '919777666555@s.whatsapp.net',
    senderName: 'Sender',
    ts: Date.now(),
    text: '',
    kind: 'unknown',
    isGroup: true,
    fromMe: false
  }).id;
  assert.ok(legacyPhId > 0);
  const pdfFile = path.join(tmp, 'report.pdf');
  fs.writeFileSync(pdfFile, 'PDF-DATA');
  const upgraded = db.saveMessage({
    waId: 'retry-pdf-2',
    groupJid: grp,
    senderJid: '919777666555@s.whatsapp.net',
    senderName: 'Sender',
    ts: Date.now(),
    text: '',
    kind: 'documentMessage',
    mediaFilePath: pdfFile,
    mediaFileName: 'report.pdf',
    mediaMimeType: 'application/pdf',
    mediaFileSize: 8,
    isGroup: true,
    fromMe: false
  });
  assert.strictEqual(upgraded.id, legacyPhId);
  assert.ok(db.listMedia({ chatJid: grp }).some((m) => m.file_name === 'report.pdf'));
});

console.log('\ngoogle drive sync');
await testAsync('createDriveSync authenticates, uploads unsynced files, chat.txt, and agent.db, and updates chat.txt in place', async () => {
  const credsFile = path.join(tmp, 'google-creds.json');
  const tokenFile = path.join(tmp, 'google-token.json');
  fs.writeFileSync(credsFile, JSON.stringify({
    installed: {
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      token_uri: 'https://oauth2.googleapis.com/token',
      redirect_uris: ['http://localhost']
    }
  }));

  const calls = [];
  let nextId = 1;
  const fakeFetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({
        access_token: 'fake-access-token',
        refresh_token: 'fake-refresh-token',
        expires_in: 3600
      }), { status: 200 });
    }
    if (url.includes('/drive/v3/files?q=')) {
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (url.includes('/drive/v3/files?fields=id')) {
      const id = `folder-${nextId++}`;
      return new Response(JSON.stringify({ id }), { status: 200 });
    }
    if (url.includes('/upload/drive/v3/files')) {
      const id = opts.method === 'PATCH' ? url.split('/files/')[1].split('?')[0] : `file-${nextId++}`;
      return new Response(JSON.stringify({ id, webViewLink: `https://drive.google.com/file/d/${id}/view` }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  const drive = createDriveSync({
    cfg: {
      ...config,
      allowed_groups: [],
      google_drive: {
        enabled: true,
        credentials_file: credsFile,
        token_file: tokenFile,
        root_folder_name: 'WhatsApp-AI-Agent',
        sync_on_message: true
      }
    },
    fetchImpl: fakeFetch,
    log: () => { }
  });

  const authUrl = drive.getAuthUrl('http://localhost:3200/oauth/google/callback');
  assert.match(authUrl, /accounts\.google\.com/);
  assert.match(authUrl, /drive\.file/);

  await drive.exchangeCode('auth-code-123', 'http://localhost:3200/oauth/google/callback');
  assert.strictEqual(drive.isConnected(), true);

  const syncRes1 = await drive.syncAll();
  assert.strictEqual(syncRes1.ok, true);
  assert.ok(syncRes1.mediaUploaded >= 1, 'expected local files uploaded to Drive');
  assert.ok(syncRes1.chatsSynced >= 1, 'expected authorized chat.txt uploaded to Drive');
  assert.strictEqual(syncRes1.dbSynced, true, 'expected agent.db uploaded to Drive');
  assert.strictEqual(db.listUnsyncedMedia(50).length, 0, 'all existing media should now have drive_file_id');

  // Force re-sync -> should PATCH existing chat.txt and agent.db instead of creating duplicates
  const syncRes2 = await drive.syncAll({ forceChats: true });
  assert.strictEqual(syncRes2.ok, true);
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('/upload/drive/v3/files/')), 'expected PATCH update on re-sync');
});

console.log('\nrate-limit resilience');
await testAsync('createLlm falls back to next Groq model on 429 rate limit', async () => {
  const triedModels = [];
  const fakeLlmFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    triedModels.push(body.model);
    if (body.model === 'openai/gpt-oss-20b') {
      return new Response('{"error":{"message":"Rate limit reached"}}', { status: 429 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: 'Fallback worked' } }] }), { status: 200 });
  };
  const client = createLlm({ apiKey: 'test-key', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b', temperature: 0.2, timeoutMs: 5000 }, fakeLlmFetch);
  const out = await client.chat([{ role: 'user', content: 'hi' }]);
  assert.strictEqual(out, 'Fallback worked');
  assert.deepStrictEqual(triedModels, ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);
});

await testAsync('handleAskDetailed returns direct SQLite matches when LLM fails with 429', async () => {
  const ytGroup = '120363000000000555@g.us';
  db.upsertChat({ jid: ytGroup, name: 'Links Group', is_group: 1, managed: 1 });
  db.saveMessage({
    waId: 'yt-msg-1',
    groupJid: ytGroup,
    senderJid: '919888777666@s.whatsapp.net',
    senderName: 'Sanu',
    ts: Date.now(),
    text: 'Check this youtube video https://youtube.com/watch?v=demo123',
    kind: 'conversation',
    isGroup: true,
    fromMe: false
  });
  const res = await handleAskDetailed({
    question: 'Any youtube video',
    senderJid: 'dashboard@owner',
    chatJid: 'dashboard@owner',
    fromMe: true,
    isAuthorized: true,
    ctx: {
      config: { ...config, allowed_groups: [] },
      llm: { async answerQuestion() { throw new Error('LLM error 429: Rate limit reached'); } }
    }
  });
  assert.match(res.answer, /youtube\.com\/watch\?v=demo123/);
});

test('openDb({ clearStaleLock: true }) recovers from leftover .db.lock directory', () => {
  db.closeDb();
  const lockPath = path.join(tmp, 'agent.db.lock');
  fs.mkdirSync(lockPath, { recursive: true });
  const d = db.openDb({ clearStaleLock: true });
  assert.ok(d, 'expected database handle after clearing stale lock');
  assert.ok(db.stats().messages >= 0);
});

await testAsync('dual-session owner listener silently stores allowed personal chat messages & PDFs without replying', async () => {
  const ownerPhone = '918580958113';
  const botPhone = '917888787322';
  const peerLid = '777111222333@lid';
  const peerPhone = '919816157054@s.whatsapp.net';
  const ownerAuthCfg = { ...config, mode: 'auto', owner_number: ownerPhone, allowed_groups: [] };
  const botSent = [];
  const ownerListenerCtx = {
    llm: fakeLlm,
    config: ownerAuthCfg,
    botJids: [`${botPhone}:1@s.whatsapp.net`],
    listenerJids: [`${ownerPhone}:2@s.whatsapp.net`],
    readOnlyListener: true,
    send: () => { throw new Error('Owner listener must never send'); }
  };
  const chatbotCtx = {
    llm: {
      ...fakeLlm,
      async answerQuestion({ question, context }) {
        return `Found in context: ${context.includes('walkex.pdf') ? 'walkex.pdf present' : 'missing'}`;
      }
    },
    config: ownerAuthCfg,
    botJids: [`${botPhone}:1@s.whatsapp.net`],
    send: async (j, t) => botSent.push({ j, t })
  };

  // Owner authorizes 9816157054 via Chatbot
  const allowRes = await handleMessage(chatbotCtx, {
    waId: 'dual-allow-1',
    groupJid: `${ownerPhone}@s.whatsapp.net`,
    senderJid: `${ownerPhone}@s.whatsapp.net`,
    senderName: 'Owner',
    ts: Date.now(),
    text: '/allow 9816157054',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.match(allowRes.reason, /command: allow/);

  // Connection 9816157054 sends a PDF directly to Owner (via @lid + remoteJidAlt)
  const walkexPath = path.join(tmp, 'walkex.pdf');
  fs.writeFileSync(walkexPath, '%PDF-1.4 walkex');
  const listenerMediaRes = await handleMessage(
    {
      ...ownerListenerCtx,
      downloadMedia: async (m) => {
        m.mediaFilePath = walkexPath;
        m.mediaFileName = 'walkex.pdf';
        m.mediaMimeType = 'application/pdf';
        m.mediaFileSize = 15;
        return true;
      }
    },
    {
      waId: 'dual-peer-pdf-1',
      groupJid: peerLid,
      senderJid: peerPhone,
      senderAltJid: peerPhone,
      senderName: 'Connection',
      ts: Date.now(),
      text: '',
      kind: 'documentMessage',
      hasMedia: true,
      isGroup: false,
      fromMe: false
    }
  );
  assert.strictEqual(listenerMediaRes.stored, true);
  assert.strictEqual(listenerMediaRes.replied, false);

  // Owner Listener skips Q&A chat between Owner and Chatbot (7888787322)
  const botDmSkipRes = await handleMessage(ownerListenerCtx, {
    waId: 'dual-skip-bot-1',
    groupJid: `${botPhone}@s.whatsapp.net`,
    senderJid: `${ownerPhone}@s.whatsapp.net`,
    ts: Date.now(),
    text: 'walkex.pdf',
    kind: 'conversation',
    isGroup: false,
    fromMe: true
  });
  assert.strictEqual(botDmSkipRes.stored, false);
  assert.strictEqual(botDmSkipRes.reason, 'bot chat skipped by owner listener');

  // Owner asks Chatbot (7888787322) for walkex.pdf -> Chatbot sends it back directly!
  const askRes = await handleMessage(chatbotCtx, {
    waId: 'dual-ask-1',
    groupJid: `${ownerPhone}@s.whatsapp.net`,
    senderJid: `${ownerPhone}@s.whatsapp.net`,
    senderName: 'Owner',
    ts: Date.now(),
    text: 'walkex.pdf',
    kind: 'conversation',
    isGroup: false,
    fromMe: false
  });
  assert.strictEqual(askRes.replied, true);
  assert.ok(botSent.some((s) => typeof s.t === 'object' && s.t.document?.fileName === 'walkex.pdf'), 'expected Chatbot to send personal chat PDF stored by Owner Listener');

  // Owner asks "<topic> image" without explicit "send/show" verb -> still sends matching image directly!
  const sbImg = path.join(tmp, 'image-soundbox.jpg');
  fs.writeFileSync(sbImg, 'JPG-SOUNDBOX');
  await handleMessage(
    {
      ...ownerListenerCtx,
      downloadMedia: async (m) => {
        m.mediaFilePath = sbImg;
        m.mediaFileName = 'image-soundbox.jpg';
        m.mediaMimeType = 'image/jpeg';
        m.mediaFileSize = 12;
        return true;
      }
    },
    {
      waId: 'dual-sb-img-1',
      groupJid: peerLid,
      senderJid: peerPhone,
      senderAltJid: peerPhone,
      senderName: 'Connection',
      ts: Date.now(),
      text: 'soundbox',
      kind: 'imageMessage',
      hasMedia: true,
      isGroup: false,
      fromMe: false
    }
  );
  const sbAskRes = await handleMessage(
    {
      ...chatbotCtx,
      llm: {
        ...fakeLlm,
        async answerQuestion() {
          return 'Connection sent image-soundbox.jpg with caption "soundbox".';
        }
      }
    },
    {
      waId: 'dual-sb-ask-1',
      groupJid: `${ownerPhone}@s.whatsapp.net`,
      senderJid: `${ownerPhone}@s.whatsapp.net`,
      senderName: 'Owner',
      ts: Date.now(),
      text: 'soudbox image',
      kind: 'conversation',
      isGroup: false,
      fromMe: false
    }
  );
  assert.strictEqual(sbAskRes.replied, true);
  assert.ok(botSent.some((s) => typeof s.t === 'object' && s.t.document?.fileName === 'image-soundbox.jpg'), 'expected "soudbox image" query to send matching image directly');

  // Asking by 10-digit phone number (e.g. "in 9816157054 any message") resolves @lid chat & hides empty placeholder
  let seenPhoneContext = '';
  await handleMessage(
    {
      ...chatbotCtx,
      llm: {
        ...fakeLlm,
        async answerQuestion({ context }) {
          seenPhoneContext = context;
          return 'Yes, 919816157054 has walkex.pdf and image-soundbox.jpg.';
        }
      }
    },
    {
      waId: 'dual-phone-ask-1',
      groupJid: `${ownerPhone}@s.whatsapp.net`,
      senderJid: `${ownerPhone}@s.whatsapp.net`,
      senderName: 'Owner',
      ts: Date.now(),
      text: 'in 9816157054 any message',
      kind: 'conversation',
      isGroup: false,
      fromMe: false
    }
  );
  assert.match(seenPhoneContext, /919816157054.*messages stored: 2/);
  assert.doesNotMatch(seenPhoneContext, /9816157054 \(person, messages stored: 0\)/);
});

db.closeDb();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${passed} checks passed${process.exitCode ? ' — some FAILED' : ''}.\n`);
