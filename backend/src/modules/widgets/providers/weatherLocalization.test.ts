import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import {
  weatherProvider,
  openWeatherMapSubProvider,
  metConditionDescription,
  deriveConditionFallback,
  normalizeMetNoCondition,
  owmLang,
  MET_CONDITION_STRINGS,
  type WeatherConfig,
  type WeatherData,
} from './weather.js';
import { strings, type Language } from './i18n.js';
import type { ProviderContext } from './types.js';

// ─── Shared helpers/arbitraries ────────────────────────────────────────────────

const NUM_RUNS = 100;

const languageArb: fc.Arbitrary<Language> = fc.constantFrom('en', 'it');
const unitSystemArb: fc.Arbitrary<'metric' | 'imperial'> = fc.constantFrom('metric', 'imperial');

/**
 * Builds an arbitrary WeatherData whose `labels` are baked from the given
 * language (mirroring what both sub-providers do at fetch time).
 */
function weatherDataArb(language: Language): fc.Arbitrary<WeatherData> {
  const s = strings(language);
  return fc.record({
    temperature: fc.integer({ min: -60, max: 60 }),
    feelsLike: fc.integer({ min: -60, max: 60 }),
    humidity: fc.integer({ min: 0, max: 100 }),
    windSpeed: fc.double({ min: 0, max: 200, noNaN: true }).map((n) => Math.round(n * 10) / 10),
    windDirection: fc.integer({ min: 0, max: 359 }),
    condition: fc.constantFrom('clear', 'cloudy', 'rain', 'drizzle', 'snow', 'thunderstorm', 'fog'),
    icon: fc.constantFrom(
      'sunny',
      'cloud',
      'rainy',
      'grain',
      'weather_snowy',
      'thunderstorm',
      'foggy',
    ),
    description: fc.string({ maxLength: 20 }),
    forecast: fc.array(
      fc.record({
        date: fc.constantFrom('2025-07-16', '2025-08-01', '2025-12-25'),
        tempMin: fc.integer({ min: -60, max: 60 }),
        tempMax: fc.integer({ min: -60, max: 60 }),
        condition: fc.constantFrom('clear', 'cloudy', 'rain', 'snow'),
        icon: fc.constantFrom('sunny', 'cloud', 'rainy', 'weather_snowy'),
      }),
      { maxLength: 5 },
    ),
    unitSystem: unitSystemArb,
    generatedAt: fc.constant('2025-07-15T12:00:00Z'),
    labels: fc.constant({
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
    }),
  });
}

const renderConfig: WeatherConfig = { provider: 'openweathermap', lat: 0, lon: 0, apiKey: 'k' };

// ─── Property 6: Weather labels match the configured language ───────────────────

describe('Feature: widget-dashboard-localization, Property 6: Weather labels match the configured language', () => {
  // Generate a language and a matching WeatherData (labels baked from that language).
  const langAndDataArb = languageArb.chain((language) =>
    weatherDataArb(language).map((data) => ({ language, data })),
  );

  it('rendered fragment contains the configured language translations of Feels like / Humidity / Wind', () => {
    fc.assert(
      fc.property(langAndDataArb, ({ language, data }) => {
        const s = strings(language);
        const html = weatherProvider.render(data, renderConfig);

        // The rendered fragment must contain each label in the configured language.
        expect(html).toContain(s.weatherFeelsLike);
        expect(html).toContain(s.weatherHumidity);
        expect(html).toContain(s.weatherWind);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 7: Weather numeric readings depend only on unit system ────────────

describe('Feature: widget-dashboard-localization, Property 7: Weather numeric readings depend only on unit system', () => {
  it('numeric temp/wind readings and unit labels are identical across languages and match unitSystem', () => {
    // For any two languages (en, it) and shared underlying readings, render both.
    const langA: Language = 'en';
    const langB: Language = 'it';

    fc.assert(
      fc.property(weatherDataArb(langA), (baseData) => {
        const sA = strings(langA);
        const sB = strings(langB);

        const dataA: WeatherData = {
          ...baseData,
          labels: {
            feelsLike: sA.weatherFeelsLike,
            humidity: sA.weatherHumidity,
            wind: sA.weatherWind,
            today: sA.weatherToday,
            weekdaysShort: sA.weatherWeekdaysShort,
            sunrise: sA.weatherSunrise,
            sunset: sA.weatherSunset,
            pressure: sA.weatherPressure,
            compass: sA.weatherCompass,
            airQuality: sA.weatherAirQuality,
          },
        };
        const dataB: WeatherData = {
          ...baseData,
          labels: {
            feelsLike: sB.weatherFeelsLike,
            humidity: sB.weatherHumidity,
            wind: sB.weatherWind,
            today: sB.weatherToday,
            weekdaysShort: sB.weatherWeekdaysShort,
            sunrise: sB.weatherSunrise,
            sunset: sB.weatherSunset,
            pressure: sB.weatherPressure,
            compass: sB.weatherCompass,
            airQuality: sB.weatherAirQuality,
          },
        };

        const htmlA = weatherProvider.render(dataA, renderConfig);
        const htmlB = weatherProvider.render(dataB, renderConfig);

        const unitLabel = baseData.unitSystem === 'imperial' ? '°F' : '°C';
        const windUnit = baseData.unitSystem === 'imperial' ? 'mph' : 'm/s';

        // Numeric readings + unit labels match the configured unitSystem.
        expect(htmlA).toContain(`${baseData.temperature}${unitLabel}`);
        expect(htmlA).toContain(`${baseData.feelsLike}${unitLabel}`);
        expect(htmlA).toContain(`${baseData.humidity}%`);
        expect(htmlA).toContain(`${baseData.windSpeed} ${windUnit}`);

        // Neutralize each render's label text so any remaining diff is purely
        // numeric/unit-driven; the results must be identical across languages.
        const stripLabels = (html: string, s: typeof sA): string =>
          html
            .split(s.weatherFeelsLike)
            .join('§FEELS§')
            .split(s.weatherHumidity)
            .join('§HUM§')
            .split(s.weatherWind)
            .join('§WIND§');

        expect(stripLabels(htmlA, sA)).toBe(stripLabels(htmlB, sB));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 12: OpenWeatherMap request carries the mapped language ─────────────

describe('Feature: widget-dashboard-localization, Property 12: OpenWeatherMap request carries the mapped language', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // Minimal valid OWM JSON payloads (enough for the sub-provider to parse).
  const minimalCurrent = {
    weather: [{ id: 800, description: 'clear sky' }],
    main: { temp: 20, feels_like: 19, humidity: 50 },
    wind: { speed: 3.0, deg: 180 },
  };
  const minimalForecast = {
    list: [
      {
        main: { temp: 20 },
        weather: [{ id: 800 }],
        dt_txt: '2025-07-16 12:00:00',
      },
    ],
  };

  it('both OWM request URLs (current + forecast) include lang equal to owmLang(language)', async () => {
    await fc.assert(
      fc.asyncProperty(languageArb, unitSystemArb, async (language, unitSystem) => {
        const urls: string[] = [];
        globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
          const urlStr =
            typeof url === 'string'
              ? url
              : url instanceof URL
                ? url.toString()
                : (url as Request).url;
          urls.push(urlStr);
          const body = urlStr.includes('/weather?') ? minimalCurrent : minimalForecast;
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof globalThis.fetch;

        const config: WeatherConfig = {
          provider: 'openweathermap',
          lat: 43.77,
          lon: 11.25,
          apiKey: 'test-key',
        };
        const ctx: ProviderContext = {
          timezone: 'Europe/Rome',
          unitSystem,
          language,
          locale: language,
        };

        await openWeatherMapSubProvider.fetch(config, ctx);

        const expectedLang = owmLang(language);

        // Exactly two requests: current + forecast.
        expect(urls.length).toBe(2);
        const currentUrl = urls.find((u) => u.includes('/weather?'));
        const forecastUrl = urls.find((u) => u.includes('/forecast?'));
        expect(currentUrl).toBeDefined();
        expect(forecastUrl).toBeDefined();

        // Both carry lang=<mapped code>.
        expect(currentUrl).toContain(`lang=${expectedLang}`);
        expect(forecastUrl).toContain(`lang=${expectedLang}`);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 13: MET Norway condition description matches the language map ──────

describe('Feature: widget-dashboard-localization, Property 13: MET Norway condition description matches the language map', () => {
  // Raw MET symbol codes whose canonical condition (via normalizeMetNoCondition)
  // has a map entry. Cover the standard symbol set + day/night/twilight suffixes.
  const baseCodes = [
    'clearsky',
    'fair',
    'cloudy',
    'partlycloudy',
    'rain',
    'lightrain',
    'heavyrain',
    'lightdrizzle',
    'drizzle',
    'snow',
    'lightsnow',
    'heavysnow',
    'sleet',
    'thunder',
    'heavyrainandthunder',
    'fog',
  ];
  const suffixes = ['', '_day', '_night', '_polartwilight'];

  const mappedCodeArb = fc
    .tuple(fc.constantFrom(...baseCodes), fc.constantFrom(...suffixes))
    .map(([base, suffix]) => `${base}${suffix}`)
    // Guard: only keep codes whose canonical condition truly has a map entry.
    .filter((code) => MET_CONDITION_STRINGS.en[normalizeMetNoCondition(code)] !== undefined);

  it('description equals MET_CONDITION_STRINGS[language][canonical] for mapped codes', () => {
    fc.assert(
      fc.property(mappedCodeArb, languageArb, (code, language) => {
        const canonical = normalizeMetNoCondition(code);
        const expected = MET_CONDITION_STRINGS[language][canonical];

        // Precondition: this code's canonical condition is mapped.
        expect(expected).toBeDefined();

        expect(metConditionDescription(code, language)).toBe(expected);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 14: Unmapped MET symbol code falls back to a code-derived description ──

describe('Feature: widget-dashboard-localization, Property 14: Unmapped MET symbol code falls back to a code-derived description', () => {
  // NOTE: `normalizeMetNoCondition` maps every input — including unknowns — to one
  // of the seven canonical conditions, all of which ARE present in
  // `MET_CONDITION_STRINGS` (its default branch returns 'cloudy', which is mapped).
  // So no real symbol code can reach the fallback branch via normalization alone.
  //
  // Per the design (Property 14 / Req 9.4), the fallback fires precisely when the
  // canonical condition has no map entry. We test this two ways:
  //   (a) `deriveConditionFallback` IS the code-derived description for arbitrary codes.
  //   (b) `metConditionDescription` uses that fallback for any canonical condition
  //       absent from the map — exercised by temporarily removing a map entry so the
  //       canonical condition it produces becomes genuinely unmapped, then restoring.

  // Arbitrary raw-ish symbol codes (letters + underscores), plus the standard suffixes.
  const symbolCodeArb = fc
    .stringMatching(/^[a-z]{1,12}(_[a-z]{1,12}){0,2}$/)
    .filter((c) => c.length > 0);

  it('(a) deriveConditionFallback produces the code-derived description for arbitrary codes', () => {
    fc.assert(
      fc.property(symbolCodeArb, (code) => {
        const base = code
          .replace(/_day|_night|_polartwilight/g, '')
          .replace(/_/g, ' ')
          .trim();
        const expected = base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Unknown';
        expect(deriveConditionFallback(code)).toBe(expected);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('(b) metConditionDescription falls back to deriveConditionFallback when the canonical condition is unmapped', () => {
    fc.assert(
      fc.property(mappedButRemovableCodeArb(), languageArb, (code, language) => {
        const canonical = normalizeMetNoCondition(code);
        const table = MET_CONDITION_STRINGS[language];

        // Temporarily remove the canonical entry so it becomes genuinely unmapped,
        // forcing metConditionDescription down the fallback branch, then restore.
        const saved = table[canonical];
        try {
          delete table[canonical];
          expect(metConditionDescription(code, language)).toBe(deriveConditionFallback(code));
        } finally {
          if (saved !== undefined) table[canonical] = saved;
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// Codes whose canonical condition currently HAS a map entry (so removing it makes
// it unmapped) — used to exercise the real fallback branch of metConditionDescription.
function mappedButRemovableCodeArb(): fc.Arbitrary<string> {
  const baseCodes = [
    'clearsky',
    'cloudy',
    'partlycloudy',
    'rain',
    'lightrain',
    'lightdrizzle',
    'snow',
    'sleet',
    'thunder',
    'fog',
  ];
  const suffixes = ['', '_day', '_night', '_polartwilight'];
  return fc
    .tuple(fc.constantFrom(...baseCodes), fc.constantFrom(...suffixes))
    .map(([base, suffix]) => `${base}${suffix}`)
    .filter((code) => MET_CONDITION_STRINGS.en[normalizeMetNoCondition(code)] !== undefined);
}
