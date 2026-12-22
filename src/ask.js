import { config } from './config.js';
import * as db from './db.js';
import { createLlm } from './llm.js';

const args = process.argv.slice(2);

function fmtDate(ts) {
  if (!ts) return 'unknown date';
  return new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
}

function msgLine(m) {
  return `[${fmtDate(m.ts)}] ${m.group_name || 'DM'} | ${m.sender_name || 'unknown'}: ${m.text}`;
}

db.openDb();

if (args[0] === '--stats') {
  console.log(JSON.stringify(db.stats(), null, 2));
  process.exit(0);
}

if (args[0] === '--events') {
  const kind = args[1] && !args[1].startsWith('--') ? args[1] : null;
  const rows = db.listEvents({ limit: 100, kind });
  if (!rows.length) {
    console.log('No events stored yet. Run `npm start` to log live messages, or `npm run extract` to backfill.');
    process.exit(0);
  }
  for (const e of rows) {
    console.log(
      `[${fmtDate(e.ts)}] ${(e.kind || 'event').toUpperCase()} - ${e.title || '(no title)'}` +
      (e.who ? ` | who: ${e.who}` : '') +
      (e.when_text ? ` | when: ${e.when_text}` : '') +
      (e.due_date ? ` | due: ${e.due_date}` : '') +
      (e.amount != null ? ` | amount: ${e.currency || ''}${e.amount}` : '') +
      (e.status ? ` | status: ${e.status}` : '') +
      ` | group: ${e.group_name || e.group_jid || '?'}`
    );
  }
  console.log(`\n${rows.length} event(s).`);
  process.exit(0);
}

const question = args.join(' ').trim();
if (!question) {
  console.log(`Usage:
  npm run ask -- "what did we decide about the venue?"
  npm run events                 list stored events
  npm run events -- payment      only payments
  npm run ask -- --stats         database counts`);
  process.exit(0);
}

const hits = db.searchMessages(question, 30);
const recent = db.recentAcrossGroups(20);
const events = db.listEvents({ limit: 40 });

const seen = new Set();
const merged = [];
for (const m of [...hits, ...recent]) {
  if (seen.has(m.id)) continue;
  seen.add(m.id);
  merged.push(m);
}
merged.sort((a, b) => a.ts - b.ts);

if (!merged.length && !events.length) {
  console.log('Nothing stored yet — no messages match and the database is empty.');
  console.log('Start the bot with `npm start` (log mode is enough), or seed sample data with `npm run demo`.');
  process.exit(0);
}

const context = [
  events.length ? 'EVENTS:\n' + events.map((e) => {
    const bits = [
      `[${fmtDate(e.ts)}]`,
      (e.kind || 'event').toUpperCase(),
      '-',
      e.title || '(no title)',
      e.who ? `| who: ${e.who}` : '',
      e.when_text ? `| when: ${e.when_text}` : '',
      e.due_date ? `| due: ${e.due_date}` : '',
      e.amount != null ? `| amount: ${e.currency || ''}${e.amount}` : '',
      e.status ? `| status: ${e.status}` : '',
      `| group: ${e.group_name || e.group_jid || '?'}`
    ];
    return bits.filter(Boolean).join(' ');
  }).join('\n') : '',
  merged.length ? 'MESSAGES:\n' + merged.map(msgLine).join('\n') : ''
].filter(Boolean).join('\n\n');

const llm = createLlm();
try {
  const answer = await llm.answerQuestion({ question, context, today: new Date().toISOString().slice(0, 10) });
  console.log('\n' + answer + '\n');
  console.log(`(searched ${merged.length} message(s) and ${events.length} event(s) in data/agent.db)`);

  // Log the Q&A
  db.saveQaLog({
    question,
    answer,
    sourceMessages: merged.map((m) => m.id),
    ftsQuery: question,
    matchCount: merged.length,
    answeredBy: 'llm',
    ts: Date.now()
  });
} catch (err) {
  console.error('Could not answer: ' + err.message);
  process.exit(1);
}
