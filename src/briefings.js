import * as db from './db.js';
import { config } from './config.js';

/**
 * Generate and log briefings. Designed to be called by a scheduler (node-cron).
 * ctx = { send, log }
 */
export async function generateMorningBrief({ send, log }) {
  const jobName = 'briefing.morning';
  const startedAt = Date.now();

  try {
    const stats = db.stats();
    const pendingApprovals = db.listPendingApprovals();
    const today = new Date();
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const todayEnd = todayStart + 24 * 3600 * 1000;

    // Today's meetings
    const todaysMeetings = db.listMeetingRequests().filter((m) => {
      const start = m.start_at || 0;
      return start >= todayStart && start < todayEnd && m.status === 'proposed';
    });

    // Recent activity (last 24h)
    const recentMsgs = db.recentAcrossGroups(50).filter((m) => m.ts >= todayStart);

    let brief = `*Good morning! 🌅 Daily Brief*\n\n`;
    brief += `*Archive stats:* ${stats.messages} messages across ${stats.chats} chats, ${stats.contacts} contacts\n`;
    brief += `*Pending approvals:* ${pendingApprovals.length}\n`;

    if (todaysMeetings.length > 0) {
      brief += `\n*Meetings today:*\n`;
      for (const m of todaysMeetings) {
        brief += `• ${m.title} — ${new Date(m.start_at || 0).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}\n`;
      }
    }

    if (recentMsgs.length > 0) {
      brief += `\n*Group highlights (last 24h):* ${recentMsgs.length} new message(s)\n`;
    }

    brief += `\nUse /ask <question> to query chat history.`;

    if (send) {
      await send(`${config.owner_number}@s.whatsapp.net`, brief);
    }

    if (log) log(`Morning brief generated: ${brief.length} chars`);

    db.logJob({
      jobName,
      status: 'completed',
      startedAt,
      completedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      detail: { stats, pendingApprovals: pendingApprovals.length, meetingsToday: todaysMeetings.length }
    });

    return brief;
  } catch (err) {
    console.error('Morning brief failed:', err.message);
    db.logJob({
      jobName,
      status: 'failed',
      startedAt,
      completedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      error: err.message
    });
    throw err;
  }
}

export async function generatePreMeetingReminder({ send, log }) {
  const jobName = 'briefing.pre_meeting';
  const startedAt = Date.now();
  const beforeMinutes = config.briefings.pre_meeting?.before_minutes ?? 15;
  const now = Date.now();
  const windowStart = now;
  const windowEnd = now + beforeMinutes * 60 * 1000;

  try {
    const meetings = db.listMeetingRequests().filter((m) => {
      const start = m.start_at || 0;
      return start >= windowStart && start <= windowEnd && m.status === 'confirmed';
    });

    for (const m of meetings) {
      const reminder = `*📅 Pre-meeting reminder (${beforeMinutes} min)*\n\n` +
        `${m.title}\n` +
        `Time: ${new Date(m.start_at || 0).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}\n` +
        (m.notes ? `Requested by: ${m.notes}\n` : '') +
        `\nUse /ask for context from previous chats.`;

      if (send) {
        await send(`${config.owner_number}@s.whatsapp.net`, reminder);
      }
      if (log) log(`Pre-meeting reminder sent for: ${m.title}`);
    }

    db.logJob({
      jobName,
      status: 'completed',
      startedAt,
      completedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      detail: { remindersSent: meetings.length }
    });

    return meetings.length;
  } catch (err) {
    console.error('Pre-meeting reminder failed:', err.message);
    db.logJob({
      jobName,
      status: 'failed',
      startedAt,
      completedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      error: err.message
    });
    throw err;
  }
}

export async function generateEveningBrief({ send, log }) {
  const jobName = 'briefing.evening';
  const startedAt = Date.now();

  try {
    const stats = db.stats();
    const pendingApprovals = db.listPendingApprovals();
    const today = new Date();
    const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();

    let brief = `*Good evening! 🌆 Daily Wrap-up*\n\n`;
    brief += `*Messages today:* ${stats.messages} total in archive\n`;
    brief += `*Pending approvals:* ${pendingApprovals.length}\n`;

    if (pendingApprovals.length > 0) {
      brief += `\n*Open approvals:*\n`;
      for (const a of pendingApprovals) {
        brief += `• #${a.short_code} — ${a.title}\n`;
      }
    }

    brief += `\nUse /ask <question> to query chat history.`;

    if (send) {
      await send(`${config.owner_number}@s.whatsapp.net`, brief);
    }

    if (log) log(`Evening brief generated: ${brief.length} chars`);

    db.logJob({
      jobName,
      status: 'completed',
      startedAt,
      completedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      detail: { stats, pendingApprovals: pendingApprovals.length }
    });

    return brief;
  } catch (err) {
    console.error('Evening brief failed:', err.message);
    db.logJob({
      jobName,
      status: 'failed',
      startedAt,
      completedAt: Date.now(),
      durationMs: Date.now() - startedAt,
      error: err.message
    });
    throw err;
  }
}
