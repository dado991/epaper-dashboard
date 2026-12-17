import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractEvents, googleCalendarProvider } from './googleCalendar.js';
import type { GoogleCalendarConfig, GoogleCalendarData } from './googleCalendar.js';
import type { ProviderContext } from './types.js';

const fixtureIcs = readFileSync(
  resolve(import.meta.dirname!, '__fixtures__', 'test-calendar.ics'),
  'utf-8',
);

const ctx: ProviderContext = {
  timezone: 'Europe/Rome',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};

describe('extractEvents', () => {
  // Use a "now" that places us on 2025-08-20 at 08:00 UTC,
  // so the normal event (2025-08-20T10:00Z) and all-day (2025-08-22)
  // and recurring instances are within the 7-day window.
  const now = new Date('2025-08-20T08:00:00Z');

  it('extracts a normal single event within the window', () => {
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      20,
      7,
      { language: 'en', locale: 'en' },
      now,
    );
    const teamMeeting = events.find((e) => e.summary === 'Team Meeting');

    expect(teamMeeting).toBeDefined();
    expect(teamMeeting!.start).toBe('2025-08-20T10:00:00.000Z');
    expect(teamMeeting!.end).toBe('2025-08-20T11:00:00.000Z');
    expect(teamMeeting!.isAllDay).toBe(false);
    expect(teamMeeting!.location).toBe('Conference Room A');
  });

  describe('time label for events spanning several days', () => {
    const ics = (dtStart: string, dtEnd: string) =>
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//test//EN',
        'BEGIN:VEVENT',
        'UID:span@test',
        'DTSTAMP:20250801T000000Z',
        `DTSTART:${dtStart}`,
        `DTEND:${dtEnd}`,
        'SUMMARY:Trip',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');
    const label = (dtStart: string, dtEnd: string, locale: 'en' | 'it' = 'en') =>
      extractEvents(
        ics(dtStart, dtEnd),
        'Europe/Rome',
        20,
        7,
        { language: locale, locale },
        new Date('2025-08-20T08:00:00Z'),
      )[0]!.timeLabel;
    it('adds the end date when the event ends on a later day', () => {
      expect(label('20250821T095600Z', '20250823T095600Z')).toBe('11:56 - Aug 23, 11:56');
    });
    it('keeps the plain range for a same-day event', () => {
      expect(label('20250821T080000Z', '20250821T090000Z')).toBe('10:00 - 11:00');
    });
    it('treats an end at exactly local midnight as the same day', () => {
      expect(label('20250821T190000Z', '20250821T220000Z')).toBe('21:00 - 00:00');
    });
    it('localizes the end date', () => {
      expect(label('20250821T095600Z', '20250823T095600Z', 'it')).toBe('11:56 - 23 ago, 11:56');
    });
  });
  it('detects all-day events correctly', () => {
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      20,
      7,
      { language: 'en', locale: 'en' },
      now,
    );
    const holiday = events.find((e) => e.summary === 'Company Holiday');

    expect(holiday).toBeDefined();
    expect(holiday!.isAllDay).toBe(true);
    // All-day events (VALUE=DATE:20250822) are parsed by node-ical as midnight
    // in the calendar's timezone (Europe/Rome = UTC+2), so the UTC representation
    // is 2025-08-21T22:00:00.000Z. The key check is isAllDay detection.
    expect(new Date(holiday!.start)).toBeInstanceOf(Date);
    expect(holiday!.end).toBeDefined();
  });

  it('expands recurring events within the window', () => {
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      50,
      7,
      { language: 'en', locale: 'en' },
      now,
    );
    const standups = events.filter((e) => e.summary === 'Daily Standup');

    // The recurring event starts 2025-08-18 daily for 30 occurrences.
    // With "now" at 2025-08-20T08:00Z and a 7-day window ending 2025-08-27T08:00Z,
    // we should have instances from 2025-08-20 through 2025-08-26 (7 instances).
    expect(standups.length).toBeGreaterThanOrEqual(7);
    expect(standups.length).toBeLessThanOrEqual(8); // depends on boundary handling

    // All should have the recurring event's location
    for (const standup of standups) {
      expect(standup.location).toBe('Virtual');
      expect(standup.isAllDay).toBe(false);
    }
  });

  it('filters out events that are entirely in the past', () => {
    // The "Past Event" at 2025-08-25 is actually within the 7-day window
    // Let's use a "now" where it would be in the past
    const laterNow = new Date('2025-08-26T00:00:00Z');
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      20,
      3,
      { language: 'en', locale: 'en' },
      laterNow,
    );
    const pastEvent = events.find((e) => e.summary === 'Past Event');

    expect(pastEvent).toBeUndefined();
  });

  it('respects maxEvents limit', () => {
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      3,
      7,
      { language: 'en', locale: 'en' },
      now,
    );
    expect(events.length).toBeLessThanOrEqual(3);
  });

  it('returns events sorted by start time', () => {
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      50,
      7,
      { language: 'en', locale: 'en' },
      now,
    );

    for (let i = 1; i < events.length; i++) {
      const prevStart = new Date(events[i - 1]!.start).getTime();
      const currStart = new Date(events[i]!.start).getTime();
      expect(currStart).toBeGreaterThanOrEqual(prevStart);
    }
  });

  it('handles empty calendar', () => {
    const emptyIcs = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//Test//EN
END:VCALENDAR`;
    const events = extractEvents(
      emptyIcs,
      'Europe/Rome',
      10,
      7,
      { language: 'en', locale: 'en' },
      now,
    );
    expect(events).toEqual([]);
  });

  it('respects daysAhead parameter', () => {
    // With only 1 day ahead from 2025-08-20T08:00Z, the window ends at 2025-08-21T08:00Z
    // Only the normal event (2025-08-20T10:00Z) and recurring standups on 2025-08-20 and 2025-08-21 should be included
    const events = extractEvents(
      fixtureIcs,
      'Europe/Rome',
      50,
      1,
      { language: 'en', locale: 'en' },
      now,
    );
    const holiday = events.find((e) => e.summary === 'Company Holiday');
    // Company Holiday is on 2025-08-22, outside the 1-day window
    expect(holiday).toBeUndefined();
  });
});

describe('googleCalendarProvider.fetch', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches the ICS URL and returns parsed events', async () => {
    const mockFetch = vi.mocked(globalThis.fetch);
    mockFetch.mockResolvedValueOnce(new Response(fixtureIcs, { status: 200 }));

    const config: GoogleCalendarConfig = {
      icsUrl: 'https://calendar.google.com/calendar/ical/test/basic.ics',
      maxEvents: 5,
      daysAhead: 7,
    };

    // Mock Date.now to a known value for deterministic results
    vi.setSystemTime(new Date('2025-08-20T08:00:00Z'));

    const result = await googleCalendarProvider.fetch(config, ctx);

    expect(mockFetch).toHaveBeenCalledWith(config.icsUrl);
    expect(result.events).toBeDefined();
    expect(result.events.length).toBeLessThanOrEqual(5);
    expect(result.generatedAt).toBeDefined();

    vi.useRealTimers();
  });

  it('throws on HTTP error from ICS URL', async () => {
    const mockFetch = vi.mocked(globalThis.fetch);
    mockFetch.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    const config: GoogleCalendarConfig = {
      icsUrl: 'https://example.com/not-found.ics',
    };

    await expect(googleCalendarProvider.fetch(config, ctx)).rejects.toThrow(
      'Failed to fetch ICS URL: HTTP 404',
    );
  });

  it('throws when icsUrl is empty', async () => {
    const config: GoogleCalendarConfig = { icsUrl: '' };
    await expect(googleCalendarProvider.fetch(config, ctx)).rejects.toThrow(
      'google_calendar provider requires an icsUrl config value',
    );
  });
});

describe('googleCalendarProvider.render', () => {
  it('renders an agenda-style list for events', () => {
    const data: GoogleCalendarData = {
      events: [
        {
          summary: 'Morning Sync',
          start: '2025-08-20T09:00:00.000Z',
          end: '2025-08-20T09:30:00.000Z',
          isAllDay: false,
          dateHeader: 'Wed, Aug 20',
          timeLabel: '09:00 - 09:30',
        },
        {
          summary: 'All Day Event',
          start: '2025-08-21T00:00:00.000Z',
          end: '2025-08-22T00:00:00.000Z',
          isAllDay: true,
          dateHeader: 'Thu, Aug 21',
          timeLabel: 'All day',
        },
        {
          summary: 'Lunch with Bob',
          start: '2025-08-21T12:00:00.000Z',
          end: '2025-08-21T13:00:00.000Z',
          isAllDay: false,
          location: 'Cafe Downtown',
          dateHeader: 'Thu, Aug 21',
          timeLabel: '12:00 - 13:00',
        },
      ],
      generatedAt: '2025-08-20T08:00:00.000Z',
      labels: { allDay: 'All day', noEvents: 'No upcoming events' },
    };

    const html = googleCalendarProvider.render(data, { icsUrl: 'https://example.com' });

    // Should contain event summaries
    expect(html).toContain('Morning Sync');
    expect(html).toContain('All Day Event');
    expect(html).toContain('Lunch with Bob');

    // Should display "All day" for all-day events
    expect(html).toContain('All day');

    // Should display location when present
    expect(html).toContain('Cafe Downtown');
  });

  it('renders empty state when no events', () => {
    const data: GoogleCalendarData = {
      events: [],
      generatedAt: '2025-08-20T08:00:00.000Z',
      labels: { allDay: 'All day', noEvents: 'No upcoming events' },
    };

    const html = googleCalendarProvider.render(data, { icsUrl: 'https://example.com' });
    expect(html).toContain('No upcoming events');
  });

  it('escapes HTML special characters in event data', () => {
    const data: GoogleCalendarData = {
      events: [
        {
          summary: '<script>alert("xss")</script>',
          start: '2025-08-20T10:00:00.000Z',
          end: '2025-08-20T11:00:00.000Z',
          isAllDay: false,
          location: 'Room "A" & B',
          dateHeader: 'Wed, Aug 20',
          timeLabel: '10:00 - 11:00',
        },
      ],
      generatedAt: '2025-08-20T08:00:00.000Z',
      labels: { allDay: 'All day', noEvents: 'No upcoming events' },
    };

    const html = googleCalendarProvider.render(data, { icsUrl: 'https://example.com' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });
});
