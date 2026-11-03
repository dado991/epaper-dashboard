/**
 * Italian end-to-end render integration tests (Task 12.1).
 *
 * These tests exercise the full fetch → render → assemble path for the weather,
 * countdown, and Google Calendar widgets with an Italian `language`/`locale`
 * ProviderContext, then assert that Italian labels/messages, the Italian
 * `Tutto il giorno` all-day label, and locale-formatted date/time output appear
 * in the assembled dashboard HTML (including `<html lang="it">`).
 *
 * _Requirements: 5.1, 6.1, 7.1, 7.4, 7.5, 8.1, 10.1_
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { weatherProvider, type WeatherConfig } from './weather.js';
import { countdownProvider, type CountdownConfig } from './countdown.js';
import { googleCalendarProvider, type GoogleCalendarConfig } from './googleCalendar.js';
import type { ProviderContext } from './types.js';
import { formatDateTime } from './localeFormat.js';
import { renderDashboardHtml, type SlotData } from '../../render/templateEngine.js';

import metnoForecastFixture from './__fixtures__/metnoForecast.json' with { type: 'json' };

const fixtureIcs = readFileSync(
  resolve(import.meta.dirname!, '__fixtures__', 'test-calendar.ics'),
  'utf-8',
);

// Italian context: language 'it' drives translated strings, locale 'it' drives
// date/time/number formatting.
const italianCtx: ProviderContext = {
  timezone: 'Europe/Rome',
  unitSystem: 'metric',
  language: 'it',
  locale: 'it',
};

/** Minimal single-URL fetch stub returning the given body as an OK Response. */
function stubFetchOnce(body: string) {
  return vi.fn(
    async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
}

/** Assembles the fetched widget data into a full dashboard HTML document. */
function assembleHtml(slots: SlotData[], language: string): string {
  return renderDashboardHtml({
    dashboardId: 1,
    layoutTemplate: '1x3',
    resolutionWidth: 800,
    resolutionHeight: 480,
    slots,
    language,
  });
}

describe('Italian end-to-end render (weather, countdown, Google Calendar)', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it('renders Italian weather labels, countdown message, and calendar labels in assembled HTML', async () => {
    // Fix "now" so the countdown target is unambiguously in the past and the
    // calendar's all-day event falls within the look-ahead window.
    vi.setSystemTime(new Date('2025-08-20T08:00:00Z'));

    // ── Weather (MET Norway) ──────────────────────────────────────────────
    globalThis.fetch = stubFetchOnce(
      JSON.stringify(metnoForecastFixture),
    ) as typeof globalThis.fetch;
    const weatherConfig: WeatherConfig = {
      provider: 'metno',
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test/1.0',
    };
    const weatherData = await weatherProvider.fetch(weatherConfig, italianCtx);

    // Italian labels are baked into the data at fetch time.
    expect(weatherData.labels).toEqual({
      feelsLike: 'Percepita',
      humidity: 'Umidità',
      wind: 'Vento',
      today: 'Oggi',
      weekdaysShort: ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'],
      sunrise: 'Alba',
      sunset: 'Tramonto',
      pressure: 'Pressione',
      compass: ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'],
      airQuality: 'Qualità aria',
    });

    // ── Countdown (past event) ────────────────────────────────────────────
    const countdownConfig: CountdownConfig = {
      targetDate: '2000-01-01T00:00:00Z', // firmly in the past
      label: 'Evento',
    };
    const countdownData = await countdownProvider.fetch(countdownConfig, italianCtx);
    expect(countdownData.isPast).toBe(true);
    expect(countdownData.pastMessage).toBe('Evento passato');

    // ── Google Calendar ───────────────────────────────────────────────────
    globalThis.fetch = stubFetchOnce(fixtureIcs) as typeof globalThis.fetch;
    const calendarConfig: GoogleCalendarConfig = {
      icsUrl: 'https://calendar.google.com/calendar/ical/test/basic.ics',
      maxEvents: 20,
      daysAhead: 7,
    };
    const calendarData = await googleCalendarProvider.fetch(calendarConfig, italianCtx);
    expect(calendarData.labels).toEqual({
      allDay: 'Tutto il giorno',
      noEvents: 'Nessun evento in programma',
    });

    // The all-day "Company Holiday" event should carry the Italian all-day label.
    const allDayEvent = calendarData.events.find((e) => e.summary === 'Company Holiday');
    expect(allDayEvent).toBeDefined();
    expect(allDayEvent!.isAllDay).toBe(true);
    expect(allDayEvent!.timeLabel).toBe('Tutto il giorno');

    // A timed event should carry locale-formatted time output (it-IT reference).
    const timedEvent = calendarData.events.find((e) => e.summary === 'Team Meeting');
    expect(timedEvent).toBeDefined();
    const expectedTime = formatDateTime(new Date(timedEvent!.start), 'it', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Europe/Rome',
    });
    expect(timedEvent!.timeLabel).toContain(expectedTime);
    // And its date header should match the it-IT reference formatting.
    const expectedHeader = formatDateTime(new Date(timedEvent!.start), 'it', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'Europe/Rome',
    });
    expect(timedEvent!.dateHeader).toBe(expectedHeader);

    // ── Assemble the full dashboard HTML ─────────────────────────────────
    const slots: SlotData[] = [
      { slotIndex: 0, widgetType: 'weather', config: weatherConfig, data: weatherData },
      { slotIndex: 1, widgetType: 'countdown', config: countdownConfig, data: countdownData },
      { slotIndex: 2, widgetType: 'google_calendar', config: calendarConfig, data: calendarData },
    ];
    const html = assembleHtml(slots, italianCtx.language);

    // <html lang="it"> reflects the configured language (Requirement 10.1).
    expect(html).toContain('<html lang="it">');

    // Italian weather labels appear in the rendered fragment (Requirement 5.1).
    expect(html).toContain('Percepita');
    expect(html).toContain('Umidità');
    expect(html).toContain('Vento');

    // Italian countdown past-event message appears (Requirement 6.1).
    expect(html).toContain('Evento passato');

    // Italian all-day label appears in the calendar fragment (Requirement 8.1).
    expect(html).toContain('Tutto il giorno');

    // Locale-formatted date/time output appears (Requirements 7.1, 7.4, 7.5).
    expect(html).toContain(expectedHeader);
    expect(html).toContain(expectedTime);
  });

  it('renders the Italian empty-calendar message in assembled HTML', async () => {
    vi.setSystemTime(new Date('2025-08-20T08:00:00Z'));

    const emptyIcs = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Test//Test//EN
END:VCALENDAR`;
    globalThis.fetch = stubFetchOnce(emptyIcs) as typeof globalThis.fetch;

    const calendarConfig: GoogleCalendarConfig = {
      icsUrl: 'https://calendar.google.com/calendar/ical/empty/basic.ics',
    };
    const calendarData = await googleCalendarProvider.fetch(calendarConfig, italianCtx);
    expect(calendarData.events).toEqual([]);

    const slots: SlotData[] = [
      { slotIndex: 0, widgetType: 'google_calendar', config: calendarConfig, data: calendarData },
    ];
    const html = renderDashboardHtml({
      dashboardId: 2,
      layoutTemplate: 'single',
      resolutionWidth: 400,
      resolutionHeight: 300,
      slots,
      language: italianCtx.language,
    });

    expect(html).toContain('<html lang="it">');
    // Italian empty-state message appears (Requirement 8.1).
    expect(html).toContain('Nessun evento in programma');
  });
});
