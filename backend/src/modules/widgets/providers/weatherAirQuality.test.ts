import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import {
  openWeatherMapSubProvider,
  metNoSubProvider,
  weatherProvider,
  type WeatherConfig,
  type WeatherData,
} from './weather.js';
import { strings, type Language } from './i18n.js';
import type { ProviderContext } from './types.js';

import owmCurrentFixture from './__fixtures__/owmCurrent.json' with { type: 'json' };
import owmForecastFixture from './__fixtures__/owmForecast.json' with { type: 'json' };
import metnoForecastFixture from './__fixtures__/metnoForecast.json' with { type: 'json' };

// ─── Helpers ──────────────────────────────────────────────────────────────────

const enCtx: ProviderContext = {
  timezone: 'Europe/Rome',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};
const itCtx: ProviderContext = {
  timezone: 'Europe/Rome',
  unitSystem: 'metric',
  language: 'it',
  locale: 'it',
};

/**
 * Mirrors the mockFetchResponses helper in weather.test.ts: matches URL
 * substrings and returns 404 for any unmatched URL. Registering only /weather
 * and /forecast (and never /air_pollution) therefore simulates an air-pollution
 * failure while leaving core weather intact.
 */
function mockFetchResponses(responses: Map<string, unknown>) {
  return vi.fn(async (url: string | URL | Request) => {
    const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    for (const [pattern, body] of responses) {
      if (urlStr.includes(pattern)) {
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return new Response('Not found', { status: 404 });
  });
}

const owmConfig = (overrides: Partial<WeatherConfig> = {}): WeatherConfig => ({
  provider: 'openweathermap',
  lat: 43.77,
  lon: 11.25,
  apiKey: 'test-key',
  ...overrides,
});

// EN AQI 2 → 'Fair', IT AQI 2 → 'Discreta' (index aqi - 1 into weatherAqiCategories).
const EN_FAIR = strings('en').weatherAqiCategories[1]; // 'Fair'
const IT_FAIR = strings('it').weatherAqiCategories[1]; // 'Discreta'

// ─── OpenWeatherMap air-quality fetch ───────────────────────────────────────────

describe('openWeatherMapSubProvider air quality', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('does not populate airQuality and makes no air-pollution request when showAirQuality is off', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    const mockFn = mockFetchResponses(responses);
    globalThis.fetch = mockFn as unknown as typeof globalThis.fetch;

    const result = await openWeatherMapSubProvider.fetch(owmConfig(), enCtx);

    expect(result.airQuality).toBeUndefined();
    // Core weather still present.
    expect(result.temperature).toBe(23);
    // No /air_pollution request was issued.
    const calledAirPollution = mockFn.mock.calls.some(([url]) =>
      String(url).includes('/air_pollution?'),
    );
    expect(calledAirPollution).toBe(false);
  });

  it('populates airQuality with the localized "Fair" category (en) when enabled', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    responses.set('/air_pollution?', { list: [{ main: { aqi: 2 } }] });
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const result = await openWeatherMapSubProvider.fetch(
      owmConfig({ showAirQuality: true }),
      enCtx,
    );

    expect(result.airQuality).toEqual({ aqi: 2, category: EN_FAIR });
    expect(EN_FAIR).toBe('Fair');
  });

  it('populates airQuality with the localized "Discreta" category (it) when enabled', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    responses.set('/air_pollution?', { list: [{ main: { aqi: 2 } }] });
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const result = await openWeatherMapSubProvider.fetch(
      owmConfig({ showAirQuality: true }),
      itCtx,
    );

    expect(result.airQuality).toEqual({ aqi: 2, category: IT_FAIR });
    expect(IT_FAIR).toBe('Discreta');
  });

  it('leaves core weather intact and airQuality undefined when the air-pollution request fails (Req 6.5)', async () => {
    // Only /weather and /forecast are registered; /air_pollution? falls through
    // to the helper's 404, simulating an air-pollution failure.
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const result = await openWeatherMapSubProvider.fetch(
      owmConfig({ showAirQuality: true }),
      enCtx,
    );

    // Fetch still succeeds and returns full core weather.
    expect(result.airQuality).toBeUndefined();
    expect(result.temperature).toBe(23);
    expect(result.feelsLike).toBe(22);
    expect(result.humidity).toBe(55);
    expect(result.condition).toBe('cloudy');
    expect(result.forecast.length).toBeGreaterThanOrEqual(2);
  });
});

// ─── MET Norway never populates air quality ─────────────────────────────────────

describe('metNoSubProvider air quality', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('never populates airQuality even when showAirQuality is true', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    const mockFn = mockFetchResponses(responses);
    globalThis.fetch = mockFn as unknown as typeof globalThis.fetch;

    const config: WeatherConfig = {
      provider: 'metno',
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
      showAirQuality: true,
    };
    const result = await metNoSubProvider.fetch(config, enCtx);

    expect(result.airQuality).toBeUndefined();
    // MET issued no air-pollution request.
    const calledAirPollution = mockFn.mock.calls.some(([url]) =>
      String(url).includes('/air_pollution?'),
    );
    expect(calledAirPollution).toBe(false);
  });
});

// ─── Render: AQI badge visibility ────────────────────────────────────────────────

describe('weatherProvider.render air-quality badge', () => {
  function baseData(overrides: Partial<WeatherData> = {}): WeatherData {
    const s = strings('en');
    return {
      temperature: 22,
      feelsLike: 20,
      humidity: 55,
      windSpeed: 3.6,
      windDirection: 210,
      condition: 'cloudy',
      icon: 'cloud',
      description: 'few clouds',
      forecast: [
        { date: '2025-07-16', tempMin: 18, tempMax: 24, condition: 'clear', icon: 'sunny' },
      ],
      unitSystem: 'metric',
      generatedAt: '2025-07-15T12:00:00Z',
      labels: {
        feelsLike: s.weatherFeelsLike,
        humidity: s.weatherHumidity,
        wind: s.weatherWind,
        today: s.weatherToday,
        weekdaysShort: s.weatherWeekdaysShort,
        sunrise: s.weatherSunrise,
        sunset: s.weatherSunset,
        pressure: s.weatherPressure,
        compass: s.weatherCompass,
        airQuality: s.weatherAirQuality,
      },
      ...overrides,
    };
  }

  const dataWithAirQuality = baseData({ airQuality: { aqi: 2, category: EN_FAIR } });

  it('shows the AQI badge when enabled and airQuality is present', () => {
    const html = weatherProvider.render(dataWithAirQuality, owmConfig({ showAirQuality: true }));

    expect(html).toContain(strings('en').weatherAirQuality); // 'Air quality'
    expect(html).toContain('2');
    expect(html).toContain(EN_FAIR); // 'Fair'
  });

  it('hides the badge when showAirQuality is not set even if airQuality is present', () => {
    const html = weatherProvider.render(dataWithAirQuality, owmConfig());

    expect(html).not.toContain(strings('en').weatherAirQuality);
    expect(html).not.toContain(EN_FAIR);
  });

  it('hides the badge when enabled but airQuality data is absent', () => {
    const html = weatherProvider.render(baseData(), owmConfig({ showAirQuality: true }));

    expect(html).not.toContain(strings('en').weatherAirQuality);
  });

  it('renders unchanged for a config without showAirQuality (no air-quality markup)', () => {
    const withFlagUndefined = weatherProvider.render(baseData(), owmConfig());
    const withFlagFalse = weatherProvider.render(baseData(), owmConfig({ showAirQuality: false }));

    // No air-quality markup at all.
    expect(withFlagUndefined).not.toContain(strings('en').weatherAirQuality);
    expect(withFlagUndefined).not.toContain('air_pollution');
    // Explicit false and undefined produce identical output.
    expect(withFlagUndefined).toBe(withFlagFalse);
  });
});

// ─── Property 6: Air-quality confinement and resilience ──────────────────────────

describe('Feature: new-widgets, Property 6: Air-quality confinement and resilience', () => {
  let originalFetch: typeof globalThis.fetch;
  const NUM_RUNS = 100;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const languageArb: fc.Arbitrary<Language> = fc.constantFrom('en', 'it');

  it('maps any valid AQI (1–5) to the correct localized category', () => {
    // **Validates: Requirements 6.2, 6.6**
    return fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), languageArb, async (aqi, language) => {
        const responses = new Map<string, unknown>();
        responses.set('/weather?', owmCurrentFixture);
        responses.set('/forecast?', owmForecastFixture);
        responses.set('/air_pollution?', { list: [{ main: { aqi } }] });
        globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

        const ctx: ProviderContext = {
          timezone: 'Europe/Rome',
          unitSystem: 'metric',
          language,
          locale: language,
        };
        const result = await openWeatherMapSubProvider.fetch(
          owmConfig({ showAirQuality: true }),
          ctx,
        );

        const expectedCategory = strings(language).weatherAqiCategories[aqi - 1];
        expect(result.airQuality).toEqual({ aqi, category: expectedCategory });
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('keeps core weather intact and airQuality undefined for any failing air-pollution response (never throws)', () => {
    // **Validates: Requirements 6.5, 6.7**
    // Arbitrary "bad" air-pollution responses: non-2xx status, malformed JSON,
    // or well-formed-but-missing/invalid aqi. The core weather fetch must always
    // succeed and airQuality must stay undefined.
    const badAirResponseArb = fc.oneof(
      // Non-2xx statuses.
      fc
        .constantFrom(400, 401, 403, 404, 429, 500, 503)
        .map((status) => ({ kind: 'status' as const, status })),
      // Malformed / non-JSON body with a 200 status.
      fc.constant({ kind: 'malformed' as const }),
      // Well-formed JSON but missing or out-of-range aqi.
      fc
        .oneof(
          fc.constant({}),
          fc.constant({ list: [] }),
          fc.constant({ list: [{}] }),
          fc.constant({ list: [{ main: {} }] }),
          fc.record({ list: fc.constant([{ main: { aqi: null } }]) }),
          fc.integer({ min: -5, max: 0 }).map((aqi) => ({ list: [{ main: { aqi } }] })),
          fc.integer({ min: 6, max: 100 }).map((aqi) => ({ list: [{ main: { aqi } }] })),
          fc
            .double({ min: 1, max: 5, noNaN: true })
            .filter((n) => !Number.isInteger(n))
            .map((aqi) => ({
              list: [{ main: { aqi } }],
            })),
        )
        .map((body) => ({ kind: 'json' as const, body })),
    );

    return fc.assert(
      fc.asyncProperty(badAirResponseArb, languageArb, async (bad, language) => {
        globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
          const urlStr =
            typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
          if (urlStr.includes('/weather?')) {
            return new Response(JSON.stringify(owmCurrentFixture), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (urlStr.includes('/forecast?')) {
            return new Response(JSON.stringify(owmForecastFixture), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          // /air_pollution? — respond according to the generated failure mode.
          if (bad.kind === 'status') {
            return new Response('error', { status: bad.status });
          }
          if (bad.kind === 'malformed') {
            return new Response('<<<not json>>>', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify(bad.body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof globalThis.fetch;

        const ctx: ProviderContext = {
          timezone: 'Europe/Rome',
          unitSystem: 'metric',
          language,
          locale: language,
        };
        // Must not throw.
        const result = await openWeatherMapSubProvider.fetch(
          owmConfig({ showAirQuality: true }),
          ctx,
        );

        // Core weather intact, airQuality undefined.
        expect(result.airQuality).toBeUndefined();
        expect(result.temperature).toBe(23);
        expect(result.humidity).toBe(55);
        expect(result.condition).toBe('cloudy');
        expect(result.forecast.length).toBeGreaterThanOrEqual(1);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
