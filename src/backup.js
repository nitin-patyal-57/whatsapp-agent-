import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { config, DATA_DIR } from './config.js';
import * as db from './db.js';

const BACKUP_DIR = path.join(DATA_DIR, config.backups.dir);
const DB_PATH = path.join(DATA_DIR, 'agent.db');

export function runBackup() {
  const jobName = 'backup.nightly';
  const startedAt = Date.now();

  try {
    if (!config.backups.enabled) {
      console.log('Backups are disabled in config.');
      db.logJob({ jobName, status: 'completed', startedAt, completedAt: Date.now(), detail: { reason: 'disabled' } });
      return;
    }

    fs.mkdirSync(BACKUP_DIR, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const baseName = `backup-${timestamp}`;
    const zipPath = path.join(BACKUP_DIR, `${baseName}.zip`);
    const encPath = path.join(BACKUP_DIR, `${baseName}.zip.enc`);

    // Create a simple zip-like archive (tar equivalent using Node built-ins)
    // We'll archive the data folder (excluding auth session keys for security, or include them)
    const filesToArchive = [];
    function collectFiles(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          collectFiles(full);
        } else {
          filesToArchive.push(full);
        }
      }
    }
    collectFiles(DATA_DIR);

    // Build a simple archive: concatenate files with headers
    const archiveParts = [];
    for (const file of filesToArchive) {
      const relPath = path.relative(DATA_DIR, file);
      const content = fs.readFileSync(file);
      const header = Buffer.from(`${relPath}\n${content.length}\n`, 'utf8');
      archiveParts.push(header, content);
    }
    const archiveBuffer = Buffer.concat(archiveParts);
    fs.writeFileSync(zipPath, archiveBuffer);

    let finalPath = zipPath;

    // Encrypt if configured
    if (config.backups.encrypt) {
      const key = process.env[config.backups.encryption_key_env];
      if (!key) {
        throw new Error(`Backup encryption enabled but ${config.backups.encryption_key_env} not set in .env`);
      }
      const algorithm = 'aes-256-cbc';
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv(algorithm, Buffer.from(key, 'hex').slice(0, 32), iv);
      const encrypted = Buffer.concat([cipher.update(archiveBuffer), cipher.final()]);
      const ivHex = iv.toString('hex');
      const encWithIv = Buffer.concat([Buffer.from(ivHex + '\n', 'utf8'), encrypted]);
      fs.writeFileSync(encPath, encWithIv);
      fs.unlinkSync(zipPath); // Remove unencrypted zip
      finalPath = encPath;
    }

    // Enforce retention
    enforceRetention();

    const completedAt = Date.now();
    const durationMs = completedAt - startedAt;
    console.log(`Backup completed: ${finalPath} (${durationMs}ms)`);
    db.logJob({
      jobName,
      status: 'completed',
      startedAt,
      completedAt,
      durationMs,
      detail: { file: path.basename(finalPath), encrypted: config.backups.encrypt }
    });
  } catch (err) {
    const completedAt = Date.now();
    console.error('Backup failed:', err.message);
    db.logJob({
      jobName,
      status: 'failed',
      startedAt,
      completedAt,
      durationMs: completedAt - startedAt,
      error: err.message
    });
  }
}

function enforceRetention() {
  if (!fs.existsSync(BACKUP_DIR)) return;

  const files = fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.zip') || f.endsWith('.zip.enc'))
    .map((f) => ({ name: f, path: path.join(BACKUP_DIR, f), mtime: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  const cutoff = Date.now() - config.backups.retention_days * 24 * 3600 * 1000;
  let deleted = 0;

  for (const file of files) {
    if (file.mtime < cutoff || deleted >= files.length - config.backups.keep_last_n) {
      fs.unlinkSync(file.path);
      deleted += 1;
    }
  }

  if (deleted > 0) {
    console.log(`Retention: deleted ${deleted} old backup(s).`);
  }
}

export function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.zip') || f.endsWith('.zip.enc'))
    .map((f) => {
      const full = path.join(BACKUP_DIR, f);
      const stat = fs.statSync(full);
      return { name: f, size: stat.size, mtime: stat.mtimeMs, encrypted: f.endsWith('.enc') };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

// Run directly if called as a script
if (process.argv[1] && process.argv[1].endsWith('backup.js')) {
  const args = process.argv.slice(2);
  if (args.includes('list')) {
    const backups = listBackups();
    console.log('Available backups:');
    for (const b of backups) {
      console.log(`  ${b.name} (${b.size} bytes, ${b.encrypted ? 'encrypted' : 'plain'})`);
    }
  } else {
    runBackup();
  }
}
