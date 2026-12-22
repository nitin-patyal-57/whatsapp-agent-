import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

/**
 * Calendar Provider Abstraction
 * Supports: none (local only), google, zoho
 */

/* ------------------------------------------------------------------ */
/*  Helper: Generate meeting link                                     */
/* ------------------------------------------------------------------ */

export function generateMeetLink(provider, calendarId = 'primary') {
  if (provider === 'google') {
    return `https://meet.google.com/new-${crypto.randomBytes(4).toString('hex')}`;
  }
  if (provider === 'zoho') {
    return `https://meeting.zoho.com/${crypto.randomBytes(4).toString('hex')}`;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/*  Base Calendar Class                                               */
/* ------------------------------------------------------------------ */

export class CalendarProvider {
  constructor() {
    this.provider = config.secretary?.calendar?.provider ?? 'none';
    this.timezone = config.secretary?.meeting?.timezone ?? 'Asia/Kolkata';
    this.workingHours = config.secretary?.meeting?.working_hours ?? { start: '09:00', end: '18:00' };
    this.bufferMinutes = config.secretary?.meeting?.buffer_minutes ?? 15;
    this.maxMeetingsPerDay = config.secretary?.meeting?.max_meetings_per_day ?? 5;
    this.offDays = config.secretary?.meeting?.off_days ?? [0]; // Sunday
  }

  /**
   * Get free/busy blocks for a date range
   * Returns: [{ start, end }] in epoch ms
   */
  async getFreeBusy(startAt, endAt) {
    if (this.provider === 'google') {
      return this._getGoogleFreeBusy(startAt, endAt);
    }
    if (this.provider === 'zoho') {
      return this._getZohoFreeBusy(startAt, endAt);
    }
    // No calendar — return empty (all free)
    return [];
  }

  /**
   * Create a calendar event
   * Returns: { eventId, meetLink }
   */
  async createEvent({ title, startAt, endAt, attendees = [], description = null }) {
    if (this.provider === 'google') {
      return this._createGoogleEvent({ title, startAt, endAt, attendees, description });
    }
    if (this.provider === 'zoho') {
      return this._createZohoEvent({ title, startAt, endAt, attendees, description });
    }
    // No calendar — return local event
    return {
      eventId: `local-${Date.now()}`,
      provider: 'none',
      meetLink: null
    };
  }

  /* ----- Google Calendar ----- */

  async _getGoogleFreeBusy(startAt, endAt) {
    try {
      const credsPath = config.secretary?.calendar?.google?.credentials_file;
      let credentials;
      if (fs.existsSync(credsPath)) {
        credentials = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      } else {
        console.log('Google Calendar credentials not found at:', credsPath);
        return [];
      }

      // Check for stored token
      const tokenPath = path.join(path.dirname(credsPath), 'google-token.json');
      let token = null;
      if (fs.existsSync(tokenPath)) {
        token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      }

      if (!token) {
        console.log('Google Calendar OAuth token not found. Run setup first.');
        return [];
      }

      const { google } = await import('googleapis');
      const oauth2Client = new google.auth.OAuth2(
        credentials.web?.client_id ?? credentials.installed?.client_id,
        credentials.web?.client_secret ?? credentials.installed?.client_secret,
        credentials.web?.redirect_uris?.[0] ?? credentials.installed?.redirect_uris?.[0]
      );
      oauth2Client.setCredentials(token);

      const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
      const calendarId = config.secretary?.calendar?.google?.calendar_id ?? 'primary';

      const response = await calendar.freebusy.query({
        requestBody: {
          timeMin: new Date(startAt).toISOString(),
          timeMax: new Date(endAt).toISOString(),
          timeZone: this.timezone,
          items: [{ id: calendarId }]
        }
      });

      const busy = response.data.calendars[calendarId].busy ?? [];
      return busy.map((b) => ({
        start: new Date(b.start).getTime(),
        end: new Date(b.end).getTime()
      }));
    } catch (err) {
      console.log('Google Calendar free/busy error:', err.message);
      return [];
    }
  }

  async _createGoogleEvent({ title, startAt, endAt, attendees, description }) {
    try {
      const credsPath = config.secretary?.calendar?.google?.credentials_file;
      let credentials;
      if (fs.existsSync(credsPath)) {
        credentials = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      } else {
        throw new Error('Google Calendar credentials not found');
      }

      const tokenPath = path.join(path.dirname(credsPath), 'google-token.json');
      let token = null;
      if (fs.existsSync(tokenPath)) {
        token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
      }

      if (!token) {
        throw new Error('Google Calendar OAuth token not found. Run setup first.');
      }

      const { google } = await import('googleapis');
      const oauth2Client = new google.auth.OAuth2(
        credentials.web?.client_id ?? credentials.installed?.client_id,
        credentials.web?.client_secret ?? credentials.installed?.client_secret,
        credentials.web?.redirect_uris?.[0] ?? credentials.installed?.redirect_uris?.[0]
      );
      oauth2Client.setCredentials(token);

      const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
      const calendarId = config.secretary?.calendar?.google?.calendar_id ?? 'primary';

      const attendeesList = attendees.map((a) => ({ email: a }));

      const event = {
        summary: title,
        description: description ?? '',
        start: { dateTime: new Date(startAt).toISOString(), timeZone: this.timezone },
        end: { dateTime: new Date(endAt).toISOString(), timeZone: this.timezone },
        attendees: attendeesList,
        conferenceData: {
          createRequest: {
            requestId: crypto.randomBytes(8).toString('hex'),
            conferenceSolutionKey: { type: 'hangoutsMeet' }
          }
        }
      };

      const response = await calendar.events.insert({
        calendarId,
        resource: event,
        conferenceDataVersion: 1
      });

      const meetLink = response.data.hangoutLink || response.data.conferenceData?.entryPoints?.[0]?.uri || null;

      return {
        eventId: response.data.id,
        provider: 'google',
        meetLink
      };
    } catch (err) {
      console.log('Google Calendar create event error:', err.message);
      throw err;
    }
  }

  /* ----- Zoho Calendar (stub) ----- */

  async _getZohoFreeBusy(startAt, endAt) {
    console.log('Zoho Calendar free/busy not yet implemented');
    return [];
  }

  async _createZohoEvent({ title, startAt, endAt, attendees, description }) {
    console.log('Zoho Calendar create event not yet implemented');
    return { eventId: `zoho-${Date.now()}`, provider: 'zoho', meetLink: null };
  }
}

/* ------------------------------------------------------------------ */
/*  Slot Generator (works without calendar API)                       */
/* ------------------------------------------------------------------ */

function timeToMinutes(t) {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
}

function minutesToTime(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function generateSlots({ date, durationMin, busyBlocks = [], workingHours, bufferMinutes, offDays }) {
  const startMin = timeToMinutes(workingHours.start);
  const endMin = timeToMinutes(workingHours.end);

  // Check if day is off
  const day = new Date(date).getDay();
  if (offDays.includes(day)) return [];

  const slots = [];
  let current = startMin;

  while (current + durationMin <= endMin) {
    const slotStart = current;
    const slotEnd = current + durationMin;
    const slotStartMs = new Date(date).setHours(Math.floor(slotStart / 60), slotStart % 60, 0, 0);
    const slotEndMs = new Date(date).setHours(Math.floor(slotEnd / 60), slotEnd % 60, 0, 0);

    // Check against busy blocks
    const isFree = !busyBlocks.some((b) => slotStartMs < b.end && slotEndMs > b.start);

    if (isFree) {
      slots.push({
        start: slotStartMs,
        end: slotEndMs,
        startTime: minutesToTime(slotStart),
        endTime: minutesToTime(slotEnd)
      });
    }

    current += durationMin + bufferMinutes;
  }

  return slots;
}
