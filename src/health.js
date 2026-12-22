import os from 'node:os';
import { config, DATA_DIR } from './config.js';
import * as db from './db.js';

export function runHealthCheck() {
  const jobName = 'health.check';
  const startedAt = Date.now();

  try {
    const diskPath = config.health.disk_path || '.';
    const diskStats = fsStat(diskPath);
    const cpuLoad = os.loadavg()[0]; // 1-minute load average
    const freemem = os.freemem();
    const totalmem = os.totalmem();
    const memUsagePct = ((1 - freemem / totalmem) * 100).toFixed(1);

    let temp = null;
    if (config.health.temp_enabled) {
      try { temp = readCpuTemp(); } catch { /* temp not available on this platform */ }
    }

    const detail = {
      disk_free_percent: diskStats.freePercent,
      cpu_load_1min: cpuLoad,
      memory_usage_percent: memUsagePct,
      temperature: temp,
      uptime_seconds: Math.floor(process.uptime())
    };

    // Determine overall status
    let status = 'completed';
    const alerts = [];

    if (diskStats.freePercent < 10) {
      status = 'failed';
      alerts.push(`Disk critically low: ${diskStats.freePercent.toFixed(1)}% free`);
    } else if (diskStats.freePercent < 20) {
      alerts.push(`Disk low: ${diskStats.freePercent.toFixed(1)}% free`);
    }

    if (temp !== null && temp > 80) {
      status = 'failed';
      alerts.push(`CPU temperature high: ${temp}°C`);
    }

    const completedAt = Date.now();
    const durationMs = completedAt - startedAt;

    console.log(`Health check: ${status} — disk ${detail.disk_free_percent}% free, CPU load ${cpuLoad.toFixed(2)}, memory ${memUsagePct}%`);

    if (alerts.length > 0) {
      console.log('  Alerts:', alerts.join('; '));
    }

    db.logJob({
      jobName,
      status,
      startedAt,
      completedAt,
      durationMs,
      detail
    });

    return { status, detail, alerts };
  } catch (err) {
    const completedAt = Date.now();
    console.error('Health check failed:', err.message);
    db.logJob({
      jobName,
      status: 'failed',
      startedAt,
      completedAt,
      durationMs: completedAt - startedAt,
      error: err.message
    });
    return { status: 'failed', error: err.message };
  }
}

function fsStat(dir) {
  try {
    const stats = fsStatSync(dir);
    const total = stats.total;
    const free = stats.free;
    const freePercent = total > 0 ? (free / total) * 100 : 0;
    return { total, free, freePercent };
  } catch {
    return { total: 0, free: 0, freePercent: 0 };
  }
}

function fsStatSync(dir) {
  // Node.js doesn't have a direct disk usage API, use platform-specific approach
  if (process.platform === 'win32') {
    return win32DiskStats(dir);
  }
  return linuxDiskStats(dir);
}

function linuxDiskStats(dir) {
  const { execSync } = require('node:child_process');
  try {
    const output = execSync(`df -B1 "${dir}"`, { encoding: 'utf8' });
    const lines = output.trim().split('\n');
    const last = lines[lines.length - 1];
    const parts = last.split(/\s+/);
    // Filesystem  Size  Used  Avail  Use%  Mounted
    const total = BigInt(parts[1]);
    const free = BigInt(parts[3]);
    return { total: Number(total), free: Number(free) };
  } catch {
    return { total: 0, free: 0 };
  }
}

function win32DiskStats(dir) {
  // Simple fallback for Windows
  return { total: 0, free: 0 };
}

function readCpuTemp() {
  // Linux: read from sysfs
  const tempPaths = [
    '/sys/class/thermal/thermal_zone0/temp',
    '/sys/class/hwmon/hwmon0/temp1_input'
  ];
  for (const p of tempPaths) {
    try {
      const raw = fs.readFileSync(p, 'utf8').trim();
      const millic = parseInt(raw, 10);
      if (!isNaN(millic)) return (millic / 1000).toFixed(1);
    } catch { /* try next */ }
  }
  return null;
}

import fs from 'node:fs';

// Run directly if called as a script
if (process.argv[1] && process.argv[1].endsWith('health.js')) {
  runHealthCheck();
}
