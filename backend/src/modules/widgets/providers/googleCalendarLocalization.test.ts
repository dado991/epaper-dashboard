/**
 * Property tests for Google Calendar provider localization.
 *
 * Feature: widget-dashboard-localization
 * - Property 16: Calendar event date/time display matches the configured locale
 *   (Req 7.4, 7.5, 8.1, 8.2, 8.3, 8.4)
 *
 * The property is model-based: for any calendar event and any locale in
 * {en, it}, the baked `dateHeader` must equal the reference
 * `Intl.DateTimeFormat` date output for that locale (header options + event
 * timezone), and for a timed event each formatted time in `timeLabel` must
 * equal the reference time output. The baked all-day / no-events labels must
 * equal the configured `language`'s translations from `strings()`.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { extractEvents, googleCalendarProvider } from './googleCalendar.js';
import { bcp47, type Locale } from './localeFormat.js';
import { strings, type Language } from './i18n.js';
import type { ProviderContext } from './types.js';

const LOCALES: Locale[] = ['en', 'it'];
const LANGUAGES: Language[] = ['en', 'it'];

/** Timezones exercised for the display formatting (fixed set keeps it deterministic). */
const TIMEZONES = ['UTC', 'Europe/Rome', 'America/New_York', 'Asia/Tokyo'];

/** Header option bundle the provider uses, minus the timeZone (added per-case). */
const HEADER_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
};

/** Time option bundle the provider uses, minus the timeZone (added per-case). */
const TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
};

/** Pad a number to two digits for an ICS timestamp field. */
function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Formats a Date as an ICS UTC timestamp: YYYYMMDDTHHMMSSZ. */
function icsUtc(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** Formats a Date as an ICS all-day DATE value: YYYYMMDD (UTC calendar date). */
function icsDate(date: Date): string {
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`;
}

/** Builds a minimal single-VEVENT ICS calendar for a timed event. */
function buildTimedIcs(start: Date, end: Date, summary: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//Localization//EN',
    'BEGIN:VEVENT',
    'UID:timed-1@test',
    `DTSTART:${icsUtc(start)}`,
    `DTEND:${icsUtc(end)}`,
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

/** Builds a minimal single-VEVENT ICS calendar for an all-day event. */
function buildAllDayIcs(start: Date, end: Date, summary: string): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//Localization//EN',
    'BEGIN:VEVENT',
    'UID:allday-1@test',
    `DTSTART;VALUE=DATE:${icsDate(start)}`,
    `DTEND;VALUE=DATE:${icsDate(end)}`,
    `SUMMARY:${summary}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

function makeCtx(language: Language, locale: Locale): Pick<ProviderContext, 'language' | 'locale'> {
  return { language, locale };
}

describe('Feature: widget-dashboard-localization, Property 16: Calendar event date/time display matches the configured locale', () => {
  /**
   * **Validates: Requirements 7.4, 7.5, 8.1**
   *
   * For a timed event and any locale, the baked `dateHeader` equals the
   * reference `Intl.DateTimeFormat` date output (header options + timezone) and
   * `timeLabel` equals the reference start/end time outputs joined with ` - `.
   */
  it('bakes locale-formatted dateHeader and timeLabel for timed events', () => {
    fc.assert(
      fc.property(
        // A start instant within a broad but deterministic window.
        fc.date({
          min: new Date('2000-01-01T00:00:00.000Z'),
          max: new Date('2100-12-31T23:00:00.000Z'),
          noInvalidDate: true,
        }),
        // Duration in minutes (1 min .. 12 h), kept short so the event stays "upcoming".
        fc.integer({ min: 1, max: 720 }),
        fc.constantFrom(...LOCALES),
        fc.constantFrom(...LANGUAGES),
        fc.constantFrom(...TIMEZONES),
        (start, durationMin, locale, language, timezone) => {
          // Zero the seconds/ms so ICS second-precision round-trips exactly.
          const startMs = Math.floor(start.getTime() / 60000) * 60000;
          const startDate = new Date(startMs);
          const endDate = new Date(startMs + durationMin * 60000);

          const ics = buildTimedIcs(startDate, endDate, 'Timed Event');

          // "now" just before the event so it is within the look-ahead window.
          const now = new Date(startMs - 60000);
          const events = extractEvents(ics, timezone, 10, 3650, makeCtx(language, locale), now);

          const event = events.find((e) => e.summary === 'Timed Event');
          expect(event).toBeDefined();
          if (!event) return;
          expect(event.isAllDay).toBe(false);

          const headerOpts = { ...HEADER_OPTIONS, timeZone: timezone };
          const timeOpts = { ...TIME_OPTIONS, timeZone: timezone };

          const refHeader = new Intl.DateTimeFormat(bcp47(locale), headerOpts).format(
            new Date(event.start),
          );
          const refStart = new Intl.DateTimeFormat(bcp47(locale), timeOpts).format(
            new Date(event.start),
          );
          const refEnd = new Intl.DateTimeFormat(bcp47(locale), timeOpts).format(
            new Date(event.end),
          );

          expect(event.dateHeader).toBe(refHeader);
          // An event crossing local midnight gets the end date before the end
          // time (e.g. "19:00 - Jan 1, 00:01"); otherwise it is the plain range.
          const dayOf = (ms: number) =>
            new Intl.DateTimeFormat('en-US', { timeZone: timezone, dateStyle: 'short' }).format(
              new Date(ms),
            );
          if (dayOf(startMs) === dayOf(endDate.getTime() - 1)) {
            expect(event.timeLabel).toBe(`${refStart} - ${refEnd}`);
          } else {
            expect(event.timeLabel.startsWith(`${refStart} - `)).toBe(true);
            expect(
              event.timeLabel.endsWith(`, ${refEnd}`) || event.timeLabel.endsWith(` ${refEnd}`),
            ).toBe(true);
            expect(event.timeLabel.length).toBeGreaterThan(`${refStart} - ${refEnd}`.length);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  /**
   * **Validates: Requirements 7.4, 8.2**
   *
   * For an all-day event and any locale/language, the baked `dateHeader`
   * equals the reference date output and `timeLabel` equals the configured
   * language's "all day" translation.
   */
  it('bakes locale-formatted dateHeader and the language all-day label for all-day events', () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date('2000-01-02T00:00:00.000Z'),
          max: new Date('2100-12-30T00:00:00.000Z'),
          noInvalidDate: true,
        }),
        fc.constantFrom(...LOCALES),
        fc.constantFrom(...LANGUAGES),
        fc.constantFrom(...TIMEZONES),
        (day, locale, language, timezone) => {
          // Normalize to a UTC calendar day; end is the next day (ICS all-day convention).
          const startDay = new Date(
            Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()),
          );
          const endDay = new Date(startDay.getTime() + 24 * 60 * 60 * 1000);

          const ics = buildAllDayIcs(startDay, endDay, 'All Day Event');

          // "now" a few days before so the all-day event is upcoming.
          const now = new Date(startDay.getTime() - 2 * 24 * 60 * 60 * 1000);
          const events = extractEvents(ics, timezone, 10, 3650, makeCtx(language, locale), now);

          const event = events.find((e) => e.summary === 'All Day Event');
          expect(event).toBeDefined();
          if (!event) return;
          expect(event.isAllDay).toBe(true);

          const headerOpts = { ...HEADER_OPTIONS, timeZone: timezone };
          const refHeader = new Intl.DateTimeFormat(bcp47(locale), headerOpts).format(
            new Date(event.start),
          );

          expect(event.dateHeader).toBe(refHeader);
          expect(event.timeLabel).toBe(strings(language).calendarAllDay);
        },
      ),
      { numRuns: 200 },
    );
  });

  /**
   * **Validates: Requirements 8.3, 8.4**
   *
   * For any language, the fetched data's baked labels equal that language's
   * calendar translations, and the empty-events render uses the localized
   * no-events label.
   */
  it('bakes language-matched all-day and no-events labels', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...LANGUAGES),
        fc.constantFrom(...LOCALES),
        async (language, locale) => {
          const emptyIcs = [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'PRODID:-//Test//Localization//EN',
            'END:VCALENDAR',
          ].join('\r\n');

          const originalFetch = globalThis.fetch;
          globalThis.fetch = (async () =>
            new Response(emptyIcs, { status: 200 })) as typeof globalThis.fetch;
          try {
            const ctx: ProviderContext = {
              timezone: 'UTC',
              unitSystem: 'metric',
              language,
              locale,
            };
            const data = await googleCalendarProvider.fetch(
              { icsUrl: 'https://example.com/cal.ics' },
              ctx,
            );

            const s = strings(language);
            expect(data.labels.allDay).toBe(s.calendarAllDay);
            expect(data.labels.noEvents).toBe(s.calendarNoEvents);

            // Empty render must surface the localized no-events label.
            const html = googleCalendarProvider.render(data, {
              icsUrl: 'https://example.com/cal.ics',
            });
            expect(html).toContain(s.calendarNoEvents);
          } finally {
            globalThis.fetch = originalFetch;
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
