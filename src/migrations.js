import fs from 'node:fs';
import path from 'node:path';
import * as db from './db.js';

/**
 * Run schema migrations and optionally import legacy chat.txt data.
 * Usage: node src/migrations.js [--import-legacy]
 */

async function main() {
  const args = process.argv.slice(2);
  const importLegacy = args.includes('--import-legacy');

  db.openDb();
  console.log('Database opened:', db.DB_PATH ? 'yes' : 'no');

  // Check current schema version
  const row = db.openDb().get('SELECT MAX(version) AS v FROM schema_migrations');
  const currentVersion = row?.v ?? 0;
  console.log('Current schema version:', currentVersion);

  if (importLegacy) {
    await importLegacyData();
  }

  console.log('Migration complete.');
}

async function importLegacyData() {
  const dataDir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    console.log('No data/ directory found — skipping legacy import.');
    return;
  }

  const ownerFolders = fs.readdirSync(dataDir).filter((f) => {
    const full = path.join(dataDir, f);
    return fs.statSync(full).isDirectory() && f !== 'auth' && f !== 'backups' && f !== 'demo';
  });

  if (ownerFolders.length === 0) {
    console.log('No legacy chat folders found — skipping legacy import.');
    return;
  }

  console.log(`Found ${ownerFolders.length} legacy owner folder(s). Importing...`);

  let imported = 0;
  for (const owner of ownerFolders) {
    const ownerDir = path.join(dataDir, owner);
    const peerFolders = fs.readdirSync(ownerDir).filter((f) => {
      const full = path.join(ownerDir, f);
      return fs.statSync(full).isDirectory();
    });

    for (const peer of peerFolders) {
      const peerDir = path.join(ownerDir, peer);
      const chatFile = path.join(peerDir, 'chat.txt');
      const indexFile = path.join(peerDir, 'index.json');

      if (!fs.existsSync(chatFile) && !fs.existsSync(indexFile)) continue;

      // Determine chat JID
      const isGroup = peer.includes('@');
      const chatJid = peer;
      const chatName = isGroup ? peer : null;

      db.upsertChat({ jid: chatJid, name: chatName, is_group: isGroup ? 1 : 0, source: 'legacy' });

      // Read index for message metadata
      let index = {};
      if (fs.existsSync(indexFile)) {
        try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')); } catch { /* ignore */ }
      }

      const indexById = {};
      for (const m of index.messages || []) {
        indexById[m.id] = m;
      }

      // Read chat.txt and import messages
      if (fs.existsSync(chatFile)) {
        const lines = fs.readFileSync(chatFile, 'utf8').split('\n').filter(Boolean);
        for (const line of lines) {
          // Parse: "DD/MM/YYYY, h:mm am/pm - Sender: message"
          const match = line.match(/^(\d{2}\/\d{2}\/\d{4}, \d{1,2}:\d{2} (?:am|pm)) - (.+?): (.*)$/);
          if (!match) continue;

          const dateStr = match[1];
          const senderName = match[2];
          const text = match[3];

          // Parse date
          const dateParts = dateStr.match(/(\d{2})\/(\d{2})\/(\d{4}), (\d{1,2}):(\d{2}) (am|pm)/);
          if (!dateParts) continue;
          let hour = parseInt(dateParts[4], 10);
          const minute = parseInt(dateParts[5], 10);
          const ampm = dateParts[6];
          if (ampm === 'pm' && hour !== 12) hour += 12;
          if (ampm === 'am' && hour === 12) hour = 0;
          const ts = new Date(
            parseInt(dateParts[3], 10),
            parseInt(dateParts[2], 10) - 1,
            parseInt(dateParts[1], 10),
            hour,
            minute
          ).getTime();

          const fromMe = senderName === 'You' ? 1 : 0;
          const senderJid = fromMe ? chatJid : peer;
          const waId = `legacy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

          // Check for index metadata
          const idxMsg = indexById[ts] || index.messages?.find((m) => m.ts === ts);

          db.saveMessage({
            waId,
            groupJid: isGroup ? chatJid : null,
            groupName: isGroup ? chatName : null,
            senderJid: fromMe ? null : senderJid,
            senderName,
            ts,
            kind: 'text',
            text,
            fromMe
          });
          imported += 1;
        }
      }
    }
  }

  console.log(`Imported ${imported} message(s) from legacy chat files.`);
}

main().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
