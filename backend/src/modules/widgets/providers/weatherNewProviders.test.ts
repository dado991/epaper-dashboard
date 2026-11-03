import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  openMeteoSubProvider,
  meteoAmSubProvider,
  normalizeOpenMeteoCondition,
  normalizeMeteoAmCondition,
  type WeatherConfig,
} from './weather.js';
import type { ProviderContext } from './types.js';

import openMeteoFixture from './__fixtures__/openMeteoForecast.json' with { type: 'json' };
import meteoamFixture from './__fixtures__/meteoamForecast.json' with { type: 'json' };

// ─── Helpers ──────────────────────────────────────────────────────────────────

const enCtx: ProviderContext = {
  timezone: 'Europe/Rome',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};
const enImperialCtx: ProviderContext = { ...enCtx, unitSystem: 'imperial' };
const itCtx: ProviderContext = { ...enCtx, language: 'it', locale: 'it' };

/** Returns a fetch stub that always responds with `body` (200 JSON). */
function stubFetch(body: unknown) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
}

const openMeteoConfig = (overrides: Partial<WeatherConfig> = {}): WeatherConfig => ({
  provider: 'openmeteo',
  lat: 43.77,
  lon: 11.25,
  ...overrides,
});

const meteoAmConfig = (overrides: Partial<WeatherConfig> = {}): WeatherConfig => ({
  provider: 'meteoam',
  lat: 43.77,
  lon: 11.25,
  ...overrides,
});

// ─── Condition normalization ────────────────────────────────────────────────────

describe('normalizeOpenMeteoCondition', () => {
  it.each([
    [0, 'clear'],
    [1, 'cloudy'],
    [2, 'cloudy'],
    [3, 'cloudy'],
    [45, 'fog'],
    [48, 'fog'],
    [53, 'drizzle'],
    [63, 'rain'],
    [73, 'snow'],
    [81, 'rain'],
    [86, 'snow'],
    [95, 'thunderstorm'],
    [99, 'thunderstorm'],
  ])('maps WMO code %i to %s', (code, expected) => {
    expect(normalizeOpenMeteoCondition(code)).toBe(expected);
  });

  it('falls back to cloudy for unknown codes', () => {
    expect(normalizeOpenMeteoCondition(1234)).toBe('cloudy');
  });
});

describe('normalizeMeteoAmCondition', () => {
  it.each([
    ['01', 'clear'],
    ['02', 'clear'],
    ['31', 'clear'],
    ['03', 'fog'],
    ['05', 'cloudy'],
    ['07', 'cloudy'],
    ['08', 'rain'],
    ['09', 'rain'],
    ['10', 'thunderstorm'],
    ['11', 'snow'],
    ['16', 'snow'],
  ])('maps icon %s to %s', (icon, expected) => {
    expect(normalizeMeteoAmCondition(icon)).toBe(expected);
  });

  it('falls back to cloudy for unknown icon codes', () => {
    expect(normalizeMeteoAmCondition('99')).toBe('cloudy');
  });
});

// ─── Open-Meteo fetch ─────────────────────────────────────────────────────────

describe('openMeteoSubProvider.fetch', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('parses current conditions, forecast and hourly strip', async () => {
    globalThis.fetch = stubFetch(openMeteoFixture) as typeof globalThis.fetch;
    const result = await openMeteoSubProvider.fetch(openMeteoConfig(), enCtx);

    expect(result.temperature).toBe(24);
    expect(result.feelsLike).toBe(25);
    expect(result.humidity).toBe(55);
    expect(result.windDirection).toBe(210);
    expect(result.condition).toBe('cloudy'); // weather_code 3
    expect(result.unitSystem).toBe('metric');
    expect(result.pressure).toBe(1015);
    expect(result.pressureUnit).toBe('hPa');
    // sunrise/sunset from the first daily entry (today).
    expect(result.sunrise).toBeDefined();
    expect(result.sunset).toBeDefined();
    // No place name from Open-Meteo.
    expect(result.locationName).toBeUndefined();

    // Daily forecast skips today; up to 5 future days.
    expect(result.forecast.length).toBe(5);
    expect(result.forecast[0]?.date).toBe('2026-09-17');
    expect(result.forecast.some((f) => f.date === '2026-09-16')).toBe(false);

    // Hourly strip: up to 8 points at 3-hour steps (count depends on how many
    // fixture timestamps fall at/after "now", so assert the bound, not an exact).
    expect(result.hourly?.length).toBeGreaterThan(0);
    expect(result.hourly?.length).toBeLessThanOrEqual(8);
  });

  it('requests the correct units and no API key for imperial', async () => {
    const fetchMock = stubFetch(openMeteoFixture);
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
    await openMeteoSubProvider.fetch(openMeteoConfig(), enImperialCtx);

    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain('api.open-meteo.com');
    expect(url).toContain('temperature_unit=fahrenheit');
    expect(url).toContain('wind_speed_unit=ms');
    expect(url).not.toContain('appid');
  });

  it('throws on a non-200 response', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response('nope', { status: 500 }),
    ) as typeof globalThis.fetch;
    await expect(openMeteoSubProvider.fetch(openMeteoConfig(), enCtx)).rejects.toThrow(
      /Open-Meteo API error: 500/,
    );
  });

  it('localizes the description to Italian', async () => {
    globalThis.fetch = stubFetch(openMeteoFixture) as typeof globalThis.fetch;
    const result = await openMeteoSubProvider.fetch(openMeteoConfig(), itCtx);
    // weather_code 3 → cloudy → 'Nuvoloso'
    expect(result.description).toBe('Nuvoloso');
    expect(result.labels.feelsLike).toBe('Percepita');
  });
});

// ─── MeteoAM fetch ──────────────────────────────────────────────────────────────

describe('meteoAmSubProvider.fetch', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    // The fixture's data is anchored at 2026-09-16, and the provider skips
    // "today" using the real clock. Freeze time to the fixture's first day so
    // the "skip today" assertions are deterministic regardless of the machine
    // date.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-16T09:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
  });

  it('parses the column-oriented dataset into weather data', async () => {
    globalThis.fetch = stubFetch(meteoamFixture) as typeof globalThis.fetch;
    const result = await meteoAmSubProvider.fetch(meteoAmConfig(), enCtx);

    expect(result.unitSystem).toBe('metric');
    expect(typeof result.temperature).toBe('number');
    expect(typeof result.humidity).toBe('number');
    expect(result.pressure).toBeDefined();
    expect(result.pressureUnit).toBe('hPa');
    // No place name / sun times from this payload.
    expect(result.locationName).toBeUndefined();
    expect(result.sunrise).toBeUndefined();
    expect(result.sunset).toBeUndefined();
    // Daily forecast skips today, uses extrainfo.stats.
    expect(result.forecast.length).toBeGreaterThan(0);
    expect(result.forecast.some((f) => f.date === '2026-09-16')).toBe(false);
    // Hourly strip present.
    expect(result.hourly && result.hourly.length).toBeGreaterThan(0);
  });

  it('hits the documented MeteoAM meteogram endpoint', async () => {
    const fetchMock = stubFetch(meteoamFixture);
    globalThis.fetch = fetchMock as typeof globalThis.fetch;
    await meteoAmSubProvider.fetch(meteoAmConfig(), enCtx);

    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain('api.meteoam.it/deda-meteograms/api/GetMeteogram/preset1/43.77,11.25');
  });

  it('throws on a non-200 response', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response('nope', { status: 503 }),
    ) as typeof globalThis.fetch;
    await expect(meteoAmSubProvider.fetch(meteoAmConfig(), enCtx)).rejects.toThrow(
      /MeteoAM API error: 503/,
    );
  });

  it('converts temperatures to Fahrenheit for imperial', async () => {
    globalThis.fetch = stubFetch(meteoamFixture) as typeof globalThis.fetch;
    const metric = await meteoAmSubProvider.fetch(meteoAmConfig(), enCtx);
    globalThis.fetch = stubFetch(meteoamFixture) as typeof globalThis.fetch;
    const imperial = await meteoAmSubProvider.fetch(meteoAmConfig(), enImperialCtx);
    // Imperial temperature should be higher than the metric Celsius value.
    expect(imperial.temperature).toBeGreaterThan(metric.temperature);
  });
});
