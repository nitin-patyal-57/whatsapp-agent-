import * as db from './db.js';
import { config } from './config.js';
import { CalendarProvider, generateSlots } from './calendar.js';

const calendar = new CalendarProvider();

/**
 * Secretary Module: Meeting booking, sender classification, calendar integration.
 */

/* ------------------------------------------------------------------ */
/*  Sender Classification                                             */
/* ------------------------------------------------------------------ */

export function classifySender(jid, name = null) {
  const contact = db.getContact(jid);
  if (contact) {
    if (contact.is_blocked) return 'blocked';
    if (contact.is_vip) return 'vip';
    if (contact.is_business) return 'business';
    if (contact.is_saved) return 'saved';
    return contact.classification || 'unknown';
  }
  return 'unknown';
}

export function getMeetingDuration(classification) {
  const durations = config.secretary?.meeting?.durations ?? {
    vip: 30,
    saved: 30,
    business: 45,
    approved_unknown: 20
  };
  return durations[classification] ?? durations.unknown ?? 30;
}

export function isWithinWorkingHours(date) {
  const wh = config.secretary?.meeting?.working_hours ?? { start: '09:00', end: '18:00' };
  const offDays = config.secretary?.meeting?.off_days ?? [0];
  const day = date.getDay();
  if (offDays.includes(day)) return false;
  const h = date.getHours();
  const m = date.getMinutes();
  const [startH, startM] = wh.start.split(':').map(Number);
  const [endH, endM] = wh.end.split(':').map(Number);
  const startMin = startH * 60 + startM;
  const endMin = endH * 60 + endM;
  const curMin = h * 60 + m;
  return curMin >= startMin && curMin < endMin;
}

/* ------------------------------------------------------------------ */
/*  Meeting Request Creation                                          */
/* ------------------------------------------------------------------ */

export async function createMeetingRequest({ title, requestedBy, chatJid, whenText, dueDate, durationMin, timezone = 'Asia/Kolkata' }) {
  const contact = db.getContact(requestedBy);
  const classification = contact ? (contact.classification || 'unknown') : 'unknown';
  const duration = durationMin ?? getMeetingDuration(classification);

  const meetingId = db.saveMeetingRequest({
    title,
    requestedBy,
    chatJid,
    whenText,
    dueDate,
    durationMin: duration,
    timezone,
    status: 'proposed',
    provider: 'none',
    notes: JSON.stringify({ classification })
  });

  return { id: meetingId, title, status: 'proposed', duration_min: duration, classification, notes: JSON.stringify({ classification }) };
}

/* ------------------------------------------------------------------ */
/*  Main Meeting Flow: Handle meeting request in 1:1 chat             */
/* ------------------------------------------------------------------ */

/**
 * Process a meeting request from a 1:1 chat.
 * Returns the reply text to send back to the user.
 * ctx = { send, log, sock, botJids, llm }
 */
export async function handleMeetingRequest({ msg, llm, send, log, senderJid, senderName, chatJid, chatName }) {
  const text = (msg.text || '').trim();
  // Do not treat questions or Q&A queries as meeting booking requests
  if (!text || /[?？]\s*$/.test(text) || /^(?:what|when|where|who|which|how|why|kya|kab|kahan|kaun|kitna|kitne|batao|tell me)\b/i.test(text)) {
    return null;
  }

  const classification = classifySender(senderJid, senderName);

  // Blocked contacts → silent decline
  if (classification === 'blocked') {
    const action = config.secretary?.meeting?.blocked_action ?? 'silent';
    if (action === 'decline') {
      return 'Sorry, I cannot accept meeting requests from you.';
    }
    return null; // silent
  }

  // Ensure contact exists
  db.ensureContact(senderJid, senderName, senderJid?.replace(/@.*$/, ''), 0, 0);

  // Determine duration based on classification
  const duration = getMeetingDuration(classification);

  // Use LLM to extract meeting details from the message
  let meetingDetails;
  try {
    meetingDetails = await llm.extractMeetingDetails(msg.text, {
      senderName,
      chatName,
      ts: msg.ts,
      timezone: config.secretary?.meeting?.timezone ?? 'Asia/Kolkata',
      today: new Date().toISOString().slice(0, 10)
    });
  } catch (err) {
    log?.(`   meeting extraction skipped: ${err.message}`);
    return null;
  }

  if (!meetingDetails || !meetingDetails.is_meeting) {
    return null; // Not a meeting request
  }

  const meetingDate = meetingDetails.date ?? new Date().toISOString().slice(0, 10);
  const durationMin = meetingDetails.duration_min ?? duration;

  // Create the meeting request in DB
  const meeting = await createMeetingRequest({
    title: meetingDetails.title || 'Meeting',
    requestedBy: senderJid,
    chatJid: chatJid ?? null,
    whenText: meetingDetails.when_text ?? msg.text,
    dueDate: meetingDate,
    durationMin,
    timezone: config.secretary?.meeting?.timezone ?? 'Asia/Kolkata'
  });

  // Get free/busy for the day
  const dayStart = new Date(meetingDate);
  dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(meetingDate);
  dayEnd.setHours(23, 59, 59, 999);

  const busyBlocks = await calendar.getFreeBusy(dayStart.getTime(), dayEnd.getTime());

  // Also exclude already booked meetings from DB
  const existingMeetings = db.listMeetingRequests({ status: 'proposed' });
  const existingBlocks = existingMeetings
    .filter((m) => m.start_at && new Date(m.start_at).toISOString().slice(0, 10) === meetingDate)
    .map((m) => ({
      start: m.start_at,
      end: m.end_at ?? m.start_at + (m.duration_min ?? 60) * 60 * 1000
    }));

  const allBusy = [...busyBlocks, ...existingBlocks];

  // Generate available slots
  const slots = generateSlots({
    date: meetingDate,
    durationMin,
    busyBlocks: allBusy,
    workingHours: config.secretary?.meeting?.working_hours ?? { start: '09:00', end: '18:00' },
    bufferMinutes: config.secretary?.meeting?.buffer_minutes ?? 15,
    offDays: config.secretary?.meeting?.off_days ?? [0]
  });

  // Limit slots
  const maxSlots = config.secretary?.meeting?.slots_offered ?? 3;
  const availableSlots = slots.slice(0, maxSlots);

  if (availableSlots.length === 0) {
    return `Sorry, no free slots available on ${meetingDate} during working hours (${config.secretary?.meeting?.working_hours?.start}–${config.secretary?.meeting?.working_hours?.end} IST). Please try another day.`;
  }

  // Build slot selection message
  const slotList = availableSlots
    .map((s, i) => `${i + 1}. ${s.startTime}–${s.endTime} IST`)
    .join('\n');

  const reply = `*Meeting Request Received*\n\n` +
    `📅 Title: ${meeting.title}\n` +
    `👤 From: ${senderName}\n` +
    `📅 Date: ${meetingDate}\n` +
    `⏱ Duration: ${durationMin} minutes\n` +
    `👥 Classification: ${classification}\n\n` +
    `*Available slots:*\n${slotList}\n\n` +
    `Reply with the slot number (1, 2, or 3) to book.`;

  // Store pending slot selection for this user
  // We'll store it in a temporary state file or use the meeting_request with a status
  // For now, store slot options in the meeting request notes
  const slotData = availableSlots.map((s) => ({ start: s.start, end: s.end, startTime: s.startTime, endTime: s.endTime }));
  const d = db.openDb();
  d.run(
    `UPDATE meeting_requests SET notes = ? WHERE id = ?`,
    [JSON.stringify({ ...JSON.parse(meeting.notes || '{}'), slots: slotData }), meeting.id]
  );

  return reply;
}

/* ------------------------------------------------------------------ */
/*  Handle Slot Selection (User replies with "1", "2", "3")           */
/* ------------------------------------------------------------------ */

/**
 * Check if the message is a slot selection and process it.
 * Returns reply text or null if not a slot selection.
 */
export async function handleSlotSelection({ msg, senderJid, senderName, chatJid, llm, send, log }) {
  const text = (msg.text || '').trim();
  const slotMatch = text.match(/^(\d+)$/);
  if (!slotMatch) return null;

  const slotIndex = parseInt(slotMatch[1], 10) - 1;
  if (slotIndex < 0 || slotIndex > 2) return null;

  // Find the most recent pending meeting request from this sender
  const meetings = db.listMeetingRequests({ requestedBy: senderJid, status: 'proposed' });
  if (meetings.length === 0) return null;

  const meeting = meetings[0]; // Most recent
  let notes = {};
  try { notes = JSON.parse(meeting.notes || '{}'); } catch { /* ignore */ }

  const slots = notes.slots ?? [];
  if (!slots[slotIndex]) return null;

  const selectedSlot = slots[slotIndex];

  // Update meeting request with chosen slot
  const d = db.openDb();
  d.run(
    `UPDATE meeting_requests SET start_at = ?, end_at = ?, status = 'confirmed', notes = ? WHERE id = ?`,
    [selectedSlot.start, selectedSlot.end, JSON.stringify({ ...notes, selected_slot: slotIndex }), meeting.id]
  );

  // Create calendar event
  let meetLink = null;
  let eventId = null;
  try {
    const result = await calendar.createEvent({
      title: meeting.title,
      startAt: selectedSlot.start,
      endAt: selectedSlot.end,
      attendees: [],
      description: `Meeting with ${senderName} (${senderJid})\nRequested via WhatsApp AI Agent`
    });
    eventId = result.eventId;
    meetLink = result.meetLink;

    d.run(
      `UPDATE meeting_requests SET calendar_event_id = ?, provider = ? WHERE id = ?`,
      [eventId, result.provider, meeting.id]
    );
  } catch (err) {
    log?.(`   calendar create failed: ${err.message}`);
  }

  // Format time for display
  const startTime = new Date(selectedSlot.start).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit'
  });

  const reply = `*✅ Meeting Confirmed!*\n\n` +
    `📅 ${meeting.title}\n` +
    `⏰ ${startTime} IST\n` +
    `👤 With: ${senderName}\n` +
    `🔗 ${meetLink ? meetLink : 'No meeting link (calendar not configured)'}\n\n` +
    `You'll get a reminder 15 minutes before the meeting.`;

  return reply;
}

/* ------------------------------------------------------------------ */
/*  Get today's meetings (for /brief command)                         */
/* ------------------------------------------------------------------ */

export function getTodaysMeetings() {
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const todayEnd = todayStart + 24 * 3600 * 1000;

  return db.listMeetingRequests().filter((m) => {
    const start = m.start_at || 0;
    return start >= todayStart && start < todayEnd && m.status === 'confirmed';
  });
}

/* ------------------------------------------------------------------ */
/*  Get upcoming meetings (next 24 hours)                             */
/* ------------------------------------------------------------------ */

export function getUpcomingMeetings() {
  const now = Date.now();
  const next24h = now + 24 * 3600 * 1000;

  return db.listMeetingRequests().filter((m) => {
    const start = m.start_at || 0;
    return start >= now && start <= next24h && m.status === 'confirmed';
  });
}
