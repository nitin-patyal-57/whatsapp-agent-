import { config } from './config.js';
import * as db from './db.js';
import { createLlm } from './llm.js';

db.openDb();
const llm = createLlm();

if (!config.llm.apiKey) {
  console.error('LLM_API_KEY is missing. Add it to .env first — extraction needs the model.');
  process.exit(1);
}

let total = 0;
let processed = 0;

for (let round = 0; round < 50; round++) {
  const batch = db.messagesWithoutEvents(10);
  if (!batch.length) break;
  for (const m of batch) {
    let events = [];
    try {
      events = await llm.extractEvents(m.text, {
        ts: m.ts,
        groupName: m.group_name,
        senderName: m.sender_name
      });
      for (const e of events) {
        if (e.kind === 'meeting') {
          db.saveMeetingRequest({
            title: e.title,
            requestedBy: m.sender_jid,
            chatJid: m.group_jid,
            whenText: e.whenText,
            dueDate: e.dueDate,
            startAt: e.startAt ?? null,
            endAt: e.endAt ?? null,
            durationMin: e.durationMin ?? null,
            timezone: 'Asia/Kolkata',
            status: 'proposed',
            provider: 'none',
            notes: e.who ?? null
          });
        } else if (e.kind === 'task') {
          db.createTask({
            title: e.title,
            description: e.who ?? null,
            assignedTo: m.sender_jid,
            createdBy: m.sender_jid,
            chatJid: m.group_jid,
            dueDate: e.dueDate,
            priority: 'medium'
          });
        } else {
          db.saveEvent({
            kind: e.kind,
            title: e.title,
            senderName: m.sender_name,
            groupJid: m.group_jid,
            groupName: m.group_name,
            ts: m.ts,
            whenText: e.whenText,
            dueDate: e.dueDate,
            amount: e.amount,
            currency: e.currency,
            status: e.status,
            confidence: e.confidence
          });
        }
        total += 1;
      }
      processed += 1;
      console.log(`message ${m.id}: ${events.length} event(s)`);
    } catch (err) {
      console.log(`message ${m.id} failed: ${err.message}`);
      if (/401|403|api key|LLM_API_KEY/i.test(err.message)) process.exit(1);
    }
    db.markExtracted(m.id);
  }
}

console.log(`\nDone. ${processed} message(s) scanned, ${total} new event(s). Run \`npm run events\` to see them.`);
