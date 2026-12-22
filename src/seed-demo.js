import * as db from './db.js';

db.openDb();
const now = Date.now();
const H = 3600 * 1000;
const GROUP = '120363000000000001@g.us';
const NAME = 'Demo - Sharma Family';

// Ensure chat exists
db.upsertChat({ jid: GROUP, name: NAME, is_group: 1 });

const demo = [
  { ago: 27 * H, who: 'Rajesh Verma', text: 'Kal shaam 5 baje club house me society meeting hai. Sab log time se aa jaiye.', fromMe: false },
  { ago: 26 * H, who: 'Sunita Agarwal', text: 'Meeting ka agenda kya hai? Maintenance ka issue discuss hoga?', fromMe: false },
  { ago: 25 * H, who: 'Rajesh Verma', text: 'Haan, maintenance 500 rupaye per flat badhane ka proposal hai. Aur lift repair ka quotation bhi.', fromMe: false },
  { ago: 24 * H, who: 'Vikash Sharma', text: 'Lift ka quotation mujhe bhej dena, main compare kar lunga.', fromMe: true },
  { ago: 20 * H, who: 'Sunita Agarwal', text: 'Quotation mil gaya, 48000 rupaye ka hai OTIS ka. Payment 15 December tak karna hai.', fromMe: false },
  { ago: 8 * H, who: 'Rajesh Verma', text: 'Decision hua ki meeting 5 baje hi hogi, venue club house. Vikash quotation dekh lega.', fromMe: false },
  { ago: 5 * H, who: 'Amit Singh', text: 'Bhai mera maintenance ka payment pending hai, kal UPI se kar dunga.', fromMe: false },
  { ago: 2 * H, who: 'Sunita Agarwal', text: 'Kisiko lift wale ka number pata hai?', fromMe: false }
];

let n = 0;
for (const d of demo) {
  const senderJid = `91900000000${++n}@s.whatsapp.net`;
  db.upsertContact({ jid: senderJid, name: d.who, phone: `91900000000${n}`, is_saved: 1 });
  const id = db.saveMessage({
    waId: `demo-${n}`,
    groupJid: GROUP,
    groupName: NAME,
    senderJid,
    senderName: d.who,
    ts: now - d.ago,
    kind: 'text',
    text: d.text,
    fromMe: d.fromMe ? 1 : 0
  });
  if (id) console.log(`stored #${id}: ${d.who}: ${d.text.slice(0, 60)}`);
}

console.log(`
Seeded ${demo.length} sample messages in "${NAME}" (data/agent.db).

Next:
  npm run ask -- "meeting kab aur kahan hai?"
  npm run extract        (needs LLM_API_KEY, turns these into structured events)
  npm run events
`);
