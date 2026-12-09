/**
 * Folio — Local Study Reminder Scheduler & Calendar (.ics) Helper
 * Schedules daily government exam flashcard reminders anchored at a chosen time
 * (default 7:00 PM / 19:00) with optional repeating intervals (default every 3 hours),
 * optional quiet hours (11:00 PM – 7:00 AM), and Android/Desktop calendar export.
 */

export const DEFAULT_REMINDER_SETTINGS = {
  enabled: false,
  startTime: '19:00', // 7:00 PM local time
  intervalHours: 3, // Repeat every 3 hours (0 = once daily)
  quietHours: true, // Quiet between 23:00 and 07:00
  skipIfAllDone: true, // Skip if 0 due cards remain and user already studied today
};

const VALID_INTERVALS = new Set([0, 2, 3, 4, 6]);

/**
 * Normalizes reminder preferences into a safe, predictable shape.
 */
export function normalizeReminderSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const startTime =
    typeof src.startTime === 'string' && /^\d{2}:\d{2}$/.test(src.startTime)
      ? clampTimeString(src.startTime)
      : DEFAULT_REMINDER_SETTINGS.startTime;

  const rawInterval = Number(src.intervalHours);
  const intervalHours = VALID_INTERVALS.has(rawInterval)
    ? rawInterval
    : DEFAULT_REMINDER_SETTINGS.intervalHours;

  return {
    enabled: Boolean(src.enabled),
    startTime,
    intervalHours,
    quietHours: src.quietHours !== undefined ? Boolean(src.quietHours) : DEFAULT_REMINDER_SETTINGS.quietHours,
    skipIfAllDone:
      src.skipIfAllDone !== undefined
        ? Boolean(src.skipIfAllDone)
        : DEFAULT_REMINDER_SETTINGS.skipIfAllDone,
  };
}

function clampTimeString(hhmm) {
  const [hStr, mStr] = hhmm.split(':');
  const h = Math.max(0, Math.min(23, Number(hStr) || 0));
  const m = Math.max(0, Math.min(59, Number(mStr) || 0));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseTimeString(hhmm) {
  const clean = clampTimeString(hhmm || '19:00');
  const [h, m] = clean.split(':').map(Number);
  return { hours: h, minutes: m };
}

/**
 * Returns true if minute-of-day falls within quiet hours (23:00–06:59).
 */
export function isQuietMinute(minuteOfDay) {
  const m = ((minuteOfDay % 1440) + 1440) % 1440;
  return m >= 23 * 60 || m < 7 * 60;
}

/**
 * Returns sorted daily slot minutes (0..1439) anchored at startTime.
 * Example: startTime="19:00", intervalHours=3 -> [19:00, 22:00, 01:00, 04:00, 07:00, 10:00, 13:00, 16:00].
 * When quietHours=true, overnight slots (23:00..06:59) are filtered out unless startTime itself is overnight.
 */
export function getDailyReminderSlots(settings) {
  const cfg = normalizeReminderSettings(settings);
  const { hours, minutes } = parseTimeString(cfg.startTime);
  const anchorMin = hours * 60 + minutes;

  if (cfg.intervalHours <= 0) {
    return [anchorMin];
  }

  const stepMin = cfg.intervalHours * 60;
  const slots = new Set();
  for (let offset = 0; offset < 1440; offset += stepMin) {
    const slotMin = (anchorMin + offset) % 1440;
    if (cfg.quietHours && isQuietMinute(slotMin) && slotMin !== anchorMin) {
      continue;
    }
    slots.add(slotMin);
  }

  if (slots.size === 0) {
    slots.add(anchorMin);
  }
  return Array.from(slots).sort((a, b) => a - b);
}

/**
 * Formats a Date into a stable slot key "YYYY-MM-DDTHH:MM" (local time).
 */
export function getSlotKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${d}T${hh}:${mm}`;
}

/**
 * Computes the next scheduled reminder Date strictly after `now`
 * and the most recent scheduled reminder Date at or before `now`.
 */
export function getReminderWindow(settings, now = new Date()) {
  const slots = getDailyReminderSlots(settings);
  const nowMs = now.getTime();

  const makeDayDate = (dayOffset, slotMin) => {
    const d = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + dayOffset,
      Math.floor(slotMin / 60),
      slotMin % 60,
      0,
      0
    );
    return d;
  };

  let previous = null;
  let next = null;

  for (const dayOffset of [-1, 0, 1]) {
    for (const slotMin of slots) {
      const candidate = makeDayDate(dayOffset, slotMin);
      const ts = candidate.getTime();
      if (ts <= nowMs) {
        if (!previous || ts > previous.getTime()) {
          previous = candidate;
        }
      } else if (!next || ts < next.getTime()) {
        next = candidate;
      }
    }
  }

  return { previous, next, slots };
}

/**
 * Formats a Date into human-friendly text like "Today at 7:00 PM" or "Tomorrow at 7:00 AM".
 */
export function formatReminderDate(date, now = new Date()) {
  if (!date) return 'Not scheduled';
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow =
    date.getFullYear() === tomorrow.getFullYear() &&
    date.getMonth() === tomorrow.getMonth() &&
    date.getDate() === tomorrow.getDate();

  const timeStr = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today at ${timeStr}`;
  if (isTomorrow) return `Tomorrow at ${timeStr}`;
  return `${date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} at ${timeStr}`;
}

export function formatSlotMinute(slotMin) {
  const d = new Date(2026, 0, 1, Math.floor(slotMin / 60), slotMin % 60, 0, 0);
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * Generates an RFC 5545 .ics calendar file for Android / Desktop calendar apps
 * so the user gets guaranteed OS-level daily / repeating alarms even when the PWA is closed.
 */
export function buildReminderIcs(settings, now = new Date()) {
  const cfg = normalizeReminderSettings(settings);
  const slots = getDailyReminderSlots(cfg);

  const pad = (n) => String(n).padStart(2, '0');
  const formatLocalStamp = (d) =>
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
  const dtStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

  const events = slots.map((slotMin, idx) => {
    const h = Math.floor(slotMin / 60);
    const m = slotMin % 60;
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
    if (start.getTime() < now.getTime()) {
      start.setDate(start.getDate() + 1);
    }
    const end = new Date(start.getTime() + 20 * 60 * 1000);
    const label = formatSlotMinute(slotMin);

    return [
      'BEGIN:VEVENT',
      `UID:folio-gov-review-${idx}-${h}${pad(m)}@folio.local`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART:${formatLocalStamp(start)}`,
      `DTEND:${formatLocalStamp(end)}`,
      'RRULE:FREQ=DAILY',
      `SUMMARY:Folio Flashcard Review (${label})`,
      'DESCRIPTION:Time for your daily government job flashcard review & MCQ quiz in Folio (Bangla, English, GK, Math).',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:Time for your Folio flashcard review!',
      'TRIGGER:PT0M',
      'END:VALARM',
      'END:VEVENT',
    ].join('\r\n');
  });

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Folio//Daily Study Reminders//EN',
    'CALSCALE:GREGORIAN',
    ...events,
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}
