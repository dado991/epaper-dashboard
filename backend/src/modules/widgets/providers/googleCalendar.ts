import ical from 'node-ical';
import type { VEvent, DateWithTimeZone, ParameterValue } from 'node-ical';
import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

export interface GoogleCalendarConfig {
  /** Private iCal (.ics) URL from Google Calendar. */
  icsUrl: string;
  /** Maximum number of events to return. Default: 10. */
  maxEvents?: number;
  /** How many days ahead to look for events. Default: 7. */
  daysAhead?: number;
}

export interface CalendarEvent {
  summary: string;
  start: string; // ISO 8601
  end: string; // ISO 8601
  isAllDay: boolean;
  location?: string;
}

export interface GoogleCalendarData {
  events: CalendarEvent[];
  generatedAt: string;
  /** IANA timezone for display formatting (e.g. 'Europe/Rome'). Set from ProviderContext during fetch. */
  timezone?: string;
}

/**
 * Extracts the plain string value from a node-ical ParameterValue.
 * Properties with params are returned as `{ val, params }` objects.
 */
function paramValue(val: ParameterValue | undefined): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  return (val as { val: string }).val ?? '';
}

/**
 * Formats a Date in a given IANA timezone as an ISO-like string for display purposes.
 */
function formatInTimezone(date: Date, timezone: string): string {
  return date.toLocaleString('sv-SE', { timeZone: timezone }).replace(' ', 'T') + getOffsetSuffix(date, timezone);
}

function getOffsetSuffix(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    timeZoneName: 'shortOffset',
  }).formatToParts(date);
  const tzPart = parts.find((p) => p.type === 'timeZoneName');
  if (!tzPart) return 'Z';
  // e.g. "GMT+2" or "GMT-5:30" or "GMT"
  const match = tzPart.value.match(/GMT([+-]\d{1,2}(?::\d{2})?)?/);
  if (!match || !match[1]) return '+00:00';
  const raw = match[1];
  // Normalize "+2" to "+02:00"
  if (!raw.includes(':')) {
    const sign = raw[0]!;
    const hrs = raw.slice(1).padStart(2, '0');
    return `${sign}${hrs}:00`;
  }
  const sign = raw[0]!;
  const [hrs, mins] = raw.slice(1).split(':');
  return `${sign}${hrs!.padStart(2, '0')}:${mins!.padStart(2, '0')}`;
}

/**
 * Core event extraction logic, exported for testability.
 * Parses an ICS string and returns sorted upcoming events.
 */
export function extractEvents(
  icsData: string,
  timezone: string,
  maxEvents: number,
  daysAhead: number,
  now?: Date,
): CalendarEvent[] {
  const currentTime = now ?? new Date();
  const endWindow = new Date(currentTime.getTime() + daysAhead * 24 * 60 * 60 * 1000);

  const parsed = ical.sync.parseICS(icsData);
  const events: CalendarEvent[] = [];

  for (const key of Object.keys(parsed)) {
    const component = parsed[key];
    if (!component || component.type !== 'VEVENT') continue;

    const vevent = component as VEvent;

    if (vevent.rrule) {
      // Recurring event: expand instances within the window
      const instances = ical.expandRecurringEvent(vevent, {
        from: currentTime,
        to: endWindow,
      });

      for (const instance of instances) {
        const isAllDay = instance.isFullDay;
        events.push({
          summary: paramValue(instance.summary),
          start: instance.start.toISOString(),
          end: instance.end.toISOString(),
          isAllDay,
          ...(paramValue(vevent.location) ? { location: paramValue(vevent.location) } : {}),
        });
      }
    } else {
      // Non-recurring event: check if it falls within the window
      const start = vevent.start as DateWithTimeZone;
      const end = (vevent.end ?? start) as DateWithTimeZone;

      if (!start) continue;

      // Event is upcoming if it hasn't ended yet and starts before the window end
      if (end < currentTime || start > endWindow) continue;

      const isAllDay = vevent.datetype === 'date';

      events.push({
        summary: paramValue(vevent.summary),
        start: start.toISOString(),
        end: end.toISOString(),
        isAllDay,
        ...(paramValue(vevent.location) ? { location: paramValue(vevent.location) } : {}),
      });
    }
  }

  // Sort by start time, all-day events first within the same day
  events.sort((a, b) => {
    const aStart = new Date(a.start).getTime();
    const bStart = new Date(b.start).getTime();
    if (aStart !== bStart) return aStart - bStart;
    // All-day events first
    if (a.isAllDay && !b.isAllDay) return -1;
    if (!a.isAllDay && b.isAllDay) return 1;
    return 0;
  });

  return events.slice(0, maxEvents);
}

/**
 * Google Calendar widget provider. Fetches and parses a private .ics URL,
 * extracts upcoming events respecting the configured timezone, and normalizes
 * them into a stable data shape for rendering (Requirement 3.4).
 */
export const googleCalendarProvider: WidgetProvider<GoogleCalendarConfig, GoogleCalendarData> = {
  type: 'google_calendar',

  async fetch(config: GoogleCalendarConfig, ctx: ProviderContext): Promise<GoogleCalendarData> {
    const { icsUrl, maxEvents = 10, daysAhead = 7 } = config;

    if (!icsUrl) {
      throw new Error('google_calendar provider requires an icsUrl config value');
    }

    // Fetch the ICS data from the private URL
    const response = await globalThis.fetch(icsUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch ICS URL: HTTP ${response.status}`);
    }
    const icsData = await response.text();

    const events = extractEvents(icsData, ctx.timezone, maxEvents, daysAhead);

    return {
      events,
      generatedAt: new Date().toISOString(),
      timezone: ctx.timezone,
    };
  },

  render(data: GoogleCalendarData, _config: GoogleCalendarConfig): HtmlFragment {
    if (data.events.length === 0) {
      return '<div style="padding:8px;font-size:14px;color:#666">No upcoming events</div>';
    }

    let html = '<div style="font-family:sans-serif;padding:4px">';

    let currentDate = '';
    for (const event of data.events) {
      const startDate = new Date(event.start);
      const dateStr = startDate.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        ...(data.timezone ? { timeZone: data.timezone } : {}),
      });

      // Group by date
      if (dateStr !== currentDate) {
        currentDate = dateStr;
        html += `<div style="font-size:12px;font-weight:bold;margin-top:8px;margin-bottom:4px;border-bottom:1px solid #ccc;padding-bottom:2px">${escapeHtml(dateStr)}</div>`;
      }

      // Time range or "All day"
      let timeStr: string;
      if (event.isAllDay) {
        timeStr = 'All day';
      } else {
        const startTime = new Date(event.start).toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
          ...(data.timezone ? { timeZone: data.timezone } : {}),
        });
        const endTime = new Date(event.end).toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
          ...(data.timezone ? { timeZone: data.timezone } : {}),
        });
        timeStr = `${startTime} - ${endTime}`;
      }

      html += '<div style="margin-bottom:4px;padding-left:4px">';
      html += `<span style="font-size:11px;color:#555">${escapeHtml(timeStr)}</span> `;
      html += `<span style="font-size:13px">${escapeHtml(event.summary)}</span>`;
      if (event.location) {
        html += ` <span style="font-size:10px;color:#888">(${escapeHtml(event.location)})</span>`;
      }
      html += '</div>';
    }

    html += '</div>';
    return html;
  },
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
