import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';

const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ROOT = process.env.WA_ROOT_DIR ? path.resolve(process.env.WA_ROOT_DIR) : CODE_ROOT;
export const ENV_PATH = process.env.WA_ENV_PATH ? path.resolve(process.env.WA_ENV_PATH) : path.join(ROOT, '.env');
dotenv.config({ path: ENV_PATH });

export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
export const DB_PATH = path.join(DATA_DIR, 'agent.db');
export const AUTH_DIR = path.join(DATA_DIR, 'auth');
export const OWNER_AUTH_DIR = path.join(DATA_DIR, 'auth-owner');
export const CONFIG_PATH = path.join(ROOT, 'config.yaml');

function readYaml(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return yaml.load(text) || fallback;
  } catch {
    return fallback;
  }
}

function deepMerge(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const DEFAULT_CONFIG = {
  bot: {
    mode: 'log',
    owner_number: '',
    cooldown_seconds: 120,
    max_replies_per_hour: 20,
    min_chars: 6,
    skip_forwarded: true,
    owner_only_dm: true,
    quiet_hours: { start: '23:00', end: '07:00' },
    allowed_groups: ['all']
  },
  llm: {
    base_url: 'https://api.sarvam.ai/v1',
    model: 'sarvam-105b',
    temperature: 0.3,
    timeout_ms: 60000
  },
  whatsapp: {
    auth_dir: 'data/auth',
    mark_online_on_connect: false,
    sync_full_history: false
  },
  qa: {
    enable_fts: true,
    fts_language: 'en',
    cite_dates: true,
    answer_language: 'auto',
    max_context_messages: 25,
    allowlist: ['meeting', 'payment', 'maintenance']
  },
  secretary: {
    classification: {
      vip_numbers: [],
      business_keywords: []
    },
    meeting: {
      default_duration_min: 60,
      working_hours: { start: '09:00', end: '18:00' },
      timezone: 'Asia/Kolkata'
    },
    calendar: {
      provider: 'none',
      google: { credentials_file: 'config/google-credentials.json', calendar_id: 'primary' },
      zoho: { oauth_redirect_uri: 'http://localhost:3000/oauth/zoho/callback', calendar_id: '' }
    }
  },
  briefings: {
    morning: { enabled: true, time: '07:30', timezone: 'Asia/Kolkata', recipients: ['owner'] },
    pre_meeting: { enabled: true, before_minutes: 15 },
    evening: { enabled: true, time: '20:00', timezone: 'Asia/Kolkata' }
  },
  approvals: {
    code_prefix: 'A',
    expiry_minutes: 1440,
    require_owner_for_create: false
  },
  health: {
    check_interval_seconds: 300,
    disk_path: '.',
    temp_enabled: false
  },
  backups: {
    enabled: true,
    schedule: '0 2 * * *',
    retention_days: 30,
    encrypt: true,
    encryption_key_env: 'BACKUP_ENCRYPTION_KEY',
    dir: 'data/backups',
    keep_last_n: 7
  },
  dashboard: {
    enabled: true,
    host: '127.0.0.1',
    port: 3200
  },
  google_drive: {
    enabled: true,
    credentials_file: 'config/google-credentials.json',
    token_file: 'data/google-drive-token.json',
    root_folder_name: 'WhatsApp-AI-Agent',
    sync_interval_minutes: 5,
    sync_on_message: true
  }
};

const fileConfig = readYaml(CONFIG_PATH, {});
const merged = deepMerge(DEFAULT_CONFIG, fileConfig);

export const config = {
  // Bot-level (from config.yaml + .env overrides)
  mode: (process.env.BOT_MODE || merged.bot.mode || 'log').toLowerCase(),
  owner_number: (process.env.OWNER_NUMBER || merged.bot.owner_number || '').replace(/[^0-9]/g, ''),
  owner_listener: process.env.OWNER_LISTENER !== undefined
    ? process.env.OWNER_LISTENER === 'true'
    : Boolean((process.env.OWNER_NUMBER || merged.bot.owner_number || '').replace(/[^0-9]/g, '') && (merged.bot?.owner_listener ?? true)),
  cooldown_seconds: Number(process.env.COOLDOWN_SECONDS ?? merged.bot.cooldown_seconds),
  max_replies_per_hour: Number(process.env.MAX_REPLIES_PER_HOUR ?? merged.bot.max_replies_per_hour),
  min_chars: Number(process.env.MIN_CHARS ?? merged.bot.min_chars),
  skip_forwarded: process.env.SKIP_FORWARDED !== undefined ? process.env.SKIP_FORWARDED === 'true' : merged.bot.skip_forwarded,
  owner_only_dm: process.env.OWNER_ONLY_DM !== undefined ? process.env.OWNER_ONLY_DM === 'true' : merged.bot.owner_only_dm,
  quiet_hours: {
    start: process.env.QUIET_HOURS_START ?? merged.bot.quiet_hours.start,
    end: process.env.QUIET_HOURS_END ?? merged.bot.quiet_hours.end
  },
  allowed_groups: merged.bot.allowed_groups,

  // LLM
  llm: {
    apiKey: process.env.LLM_API_KEY || '',
    base_url: (process.env.LLM_BASE_URL ?? merged.llm.base_url).replace(/\/+$/, ''),
    baseUrl: (process.env.LLM_BASE_URL ?? merged.llm.base_url).replace(/\/+$/, ''),
    model: process.env.LLM_MODEL ?? merged.llm.model,
    temperature: Number(process.env.LLM_TEMPERATURE ?? merged.llm.temperature),
    timeout_ms: Number(process.env.LLM_TIMEOUT_MS ?? merged.llm.timeout_ms),
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? merged.llm.timeout_ms)
  },

  // WhatsApp
  whatsapp: merged.whatsapp,

  // Q&A
  qa: merged.qa,

  // Secretary
  secretary: merged.secretary,

  // Briefings
  briefings: merged.briefings,

  // Approvals
  approvals: merged.approvals,

  // Health
  health: merged.health,

  // Backups
  backups: merged.backups,

  // Dashboard
  dashboard: {
    enabled: process.env.DASHBOARD_ENABLED !== undefined ? process.env.DASHBOARD_ENABLED === 'true' : (merged.dashboard?.enabled ?? true),
    host: process.env.DASHBOARD_HOST ?? merged.dashboard?.host ?? '127.0.0.1',
    port: Number(process.env.DASHBOARD_PORT ?? merged.dashboard?.port ?? 3200),
    token: process.env.DASHBOARD_TOKEN || ''
  },

  // Google Drive permanent sync
  google_drive: {
    enabled: process.env.GDRIVE_ENABLED !== undefined ? process.env.GDRIVE_ENABLED === 'true' : (merged.google_drive?.enabled ?? true),
    credentials_file: merged.google_drive?.credentials_file ?? 'config/google-credentials.json',
    token_file: merged.google_drive?.token_file ?? 'data/google-drive-token.json',
    root_folder_name: merged.google_drive?.root_folder_name ?? 'WhatsApp-AI-Agent',
    sync_interval_minutes: Number(merged.google_drive?.sync_interval_minutes ?? 5),
    sync_on_message: merged.google_drive?.sync_on_message ?? true
  },

  // Backwards-compatible rules alias for pipeline/rules during transition
  rules: {
    mode: configMode(),
    persona: merged.bot.persona || 'You are a helpful WhatsApp assistant. Be brief and factual.',
    language: merged.qa.answer_language,
    triggers: {
      mention: true,
      directMessage: true,
      questionMark: true,
      keywords: merged.qa.allowlist
    },
    guards: {
      allowedGroups: merged.bot.allowed_groups,
      blockedSenders: [],
      cooldownSecondsPerGroup: merged.bot.cooldown_seconds,
      maxRepliesPerHour: merged.bot.max_replies_per_hour,
      minChars: merged.bot.min_chars,
      skipForwarded: merged.bot.skip_forwarded,
      ownerOnlyDm: merged.bot.owner_only_dm,
      quietHours: merged.bot.quiet_hours
    },
    extraction: { enabled: merged.bot?.extraction_enabled ?? false, minChars: merged.bot.min_chars }
  }
};

function configMode() {
  return (process.env.BOT_MODE || merged.bot.mode || 'log').toLowerCase();
}

export function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.mkdirSync(OWNER_AUTH_DIR, { recursive: true });
}

export function updateEnvSettings(updates = {}) {
  fs.mkdirSync(path.dirname(ENV_PATH), { recursive: true });
  let text = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
  const pairs = {
    LLM_API_KEY: updates.llmApiKey,
    LLM_BASE_URL: updates.llmBaseUrl,
    LLM_MODEL: updates.llmModel,
    BOT_MODE: updates.botMode,
    OWNER_NUMBER: updates.ownerNumber
  };
  for (const [key, val] of Object.entries(pairs)) {
    if (val === undefined || val === null) continue;
    if (key === 'LLM_API_KEY' && String(val).trim() === '') continue; // keep existing key when left blank
    const clean = String(val).replace(/[\r\n]/g, '').trim();
    process.env[key] = clean;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(text)) {
      text = text.replace(re, `${key}=${clean}`);
    } else {
      text += (text && !text.endsWith('\n') ? '\n' : '') + `${key}=${clean}\n`;
    }
  }
  fs.writeFileSync(ENV_PATH, text, 'utf8');

  if (updates.llmApiKey) config.llm.apiKey = String(updates.llmApiKey).trim();
  if (updates.llmBaseUrl) {
    const cleanUrl = String(updates.llmBaseUrl).trim().replace(/\/+$/, '');
    config.llm.base_url = cleanUrl;
    config.llm.baseUrl = cleanUrl;
  }
  if (updates.llmModel) config.llm.model = String(updates.llmModel).trim();
  if (updates.botMode) {
    const m = String(updates.botMode).trim().toLowerCase();
    config.mode = m;
    config.rules.mode = m;
  }
  if (updates.ownerNumber !== undefined) {
    config.owner_number = String(updates.ownerNumber).replace(/[^0-9]/g, '');
    config.owner_listener = process.env.OWNER_LISTENER !== undefined
      ? process.env.OWNER_LISTENER === 'true'
      : Boolean(config.owner_number && (merged.bot?.owner_listener ?? true));
  }
}
