import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  openWeatherMapSubProvider,
  metNoSubProvider,
  weatherProvider,
  normalizeOwmCondition,
  normalizeMetNoCondition,
  conditionToIcon,
  celsiusToFahrenheit,
  msToMph,
} from './weather.js';
import type { ProviderContext } from './types.js';

import owmCurrentFixture from './__fixtures__/owmCurrent.json' with { type: 'json' };
import owmForecastFixture from './__fixtures__/owmForecast.json' with { type: 'json' };
import metnoForecastFixture from './__fixtures__/metnoForecast.json' with { type: 'json' };

// ─── Helpers ──────────────────────────────────────────────────────────────────

const metricCtx: ProviderContext = {
  timezone: 'Europe/Rome',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};
const imperialCtx: ProviderContext = {
  timezone: 'America/New_York',
  unitSystem: 'imperial',
  language: 'en',
  locale: 'en',
};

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

// ─── Unit conversion helpers ──────────────────────────────────────────────────

describe('celsiusToFahrenheit', () => {
  it('converts 0°C to 32°F', () => {
    expect(celsiusToFahrenheit(0)).toBe(32);
  });

  it('converts 100°C to 212°F', () => {
    expect(celsiusToFahrenheit(100)).toBe(212);
  });

  it('converts negative temperatures', () => {
    expect(celsiusToFahrenheit(-40)).toBe(-40);
  });
});

describe('msToMph', () => {
  it('converts 1 m/s to approximately 2.2 mph', () => {
    expect(msToMph(1)).toBeCloseTo(2.2, 0);
  });

  it('converts 0 m/s to 0 mph', () => {
    expect(msToMph(0)).toBe(0);
  });
});

// ─── Condition normalization ──────────────────────────────────────────────────

describe('normalizeOwmCondition', () => {
  it('maps thunderstorm range (200-299)', () => {
    expect(normalizeOwmCondition(200)).toBe('thunderstorm');
    expect(normalizeOwmCondition(232)).toBe('thunderstorm');
  });

  it('maps drizzle range (300-399)', () => {
    expect(normalizeOwmCondition(300)).toBe('drizzle');
    expect(normalizeOwmCondition(321)).toBe('drizzle');
  });

  it('maps rain range (500-599)', () => {
    expect(normalizeOwmCondition(500)).toBe('rain');
    expect(normalizeOwmCondition(531)).toBe('rain');
  });

  it('maps snow range (600-699)', () => {
    expect(normalizeOwmCondition(600)).toBe('snow');
    expect(normalizeOwmCondition(622)).toBe('snow');
  });

  it('maps fog/atmosphere range (700-799)', () => {
    expect(normalizeOwmCondition(701)).toBe('fog');
    expect(normalizeOwmCondition(741)).toBe('fog');
  });

  it('maps clear sky (800)', () => {
    expect(normalizeOwmCondition(800)).toBe('clear');
  });

  it('maps cloudy (801+)', () => {
    expect(normalizeOwmCondition(801)).toBe('cloudy');
    expect(normalizeOwmCondition(804)).toBe('cloudy');
  });
});

describe('normalizeMetNoCondition', () => {
  it('maps clearsky variants', () => {
    expect(normalizeMetNoCondition('clearsky_day')).toBe('clear');
    expect(normalizeMetNoCondition('clearsky_night')).toBe('clear');
  });

  it('maps fair to clear', () => {
    expect(normalizeMetNoCondition('fair_day')).toBe('clear');
    expect(normalizeMetNoCondition('fair_night')).toBe('clear');
  });

  it('maps rain variants', () => {
    expect(normalizeMetNoCondition('rain_day')).toBe('rain');
    expect(normalizeMetNoCondition('heavyrain_day')).toBe('rain');
    expect(normalizeMetNoCondition('lightrain_night')).toBe('rain');
  });

  it('maps snow', () => {
    expect(normalizeMetNoCondition('snow_day')).toBe('snow');
    expect(normalizeMetNoCondition('heavysnow_night')).toBe('snow');
    expect(normalizeMetNoCondition('sleet_day')).toBe('snow');
  });

  it('maps cloudy variants', () => {
    expect(normalizeMetNoCondition('cloudy')).toBe('cloudy');
    expect(normalizeMetNoCondition('partlycloudy_day')).toBe('cloudy');
  });

  it('maps thunder', () => {
    expect(normalizeMetNoCondition('thunder_day')).toBe('thunderstorm');
    expect(normalizeMetNoCondition('heavyrainandthunder_day')).toBe('thunderstorm');
  });

  it('maps fog', () => {
    expect(normalizeMetNoCondition('fog')).toBe('fog');
  });
});

describe('conditionToIcon', () => {
  it('maps all conditions to icons', () => {
    expect(conditionToIcon('clear')).toBe('sunny');
    expect(conditionToIcon('cloudy')).toBe('cloud');
    expect(conditionToIcon('rain')).toBe('rainy');
    expect(conditionToIcon('drizzle')).toBe('grain');
    expect(conditionToIcon('snow')).toBe('weather_snowy');
    expect(conditionToIcon('thunderstorm')).toBe('thunderstorm');
    expect(conditionToIcon('fog')).toBe('foggy');
    expect(conditionToIcon('unknown')).toBe('cloud');
  });
});

// ─── OpenWeatherMap Sub-Provider ──────────────────────────────────────────────

describe('openWeatherMapSubProvider', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('extracts temperature, humidity, wind from fixture (metric)', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'openweathermap' as const,
      lat: 43.77,
      lon: 11.25,
      apiKey: 'test-key',
    };
    const result = await openWeatherMapSubProvider.fetch(config, metricCtx);

    expect(result.temperature).toBe(23); // Math.round(22.5)
    expect(result.feelsLike).toBe(22); // Math.round(21.8)
    expect(result.humidity).toBe(55);
    expect(result.windSpeed).toBe(3.6);
    expect(result.windDirection).toBe(210);
    expect(result.unitSystem).toBe('metric');
  });

  it('normalizes condition from OWM weather id', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture); // id 801 -> cloudy
    responses.set('/forecast?', owmForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'openweathermap' as const,
      lat: 43.77,
      lon: 11.25,
      apiKey: 'test-key',
    };
    const result = await openWeatherMapSubProvider.fetch(config, metricCtx);

    expect(result.condition).toBe('cloudy');
    expect(result.icon).toBe('cloud');
    expect(result.description).toBe('few clouds');
  });

  it('parses forecast entries with daily aggregation', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'openweathermap' as const,
      lat: 43.77,
      lon: 11.25,
      apiKey: 'test-key',
    };
    const result = await openWeatherMapSubProvider.fetch(config, metricCtx);

    expect(result.forecast.length).toBeGreaterThanOrEqual(2);
    // First day in fixture: 2025-07-15 with temps 20.1 and 18.3
    const day1 = result.forecast.find((f) => f.date === '2025-07-15');
    expect(day1).toBeDefined();
    expect(day1!.tempMin).toBe(18); // Math.round(18.3)
    expect(day1!.tempMax).toBe(20); // Math.round(20.1)
    expect(day1!.condition).toBe('rain'); // id 500
  });

  it('builds a rolling hourly strip from the 3-hourly forecast list', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'openweathermap' as const,
      lat: 43.77,
      lon: 11.25,
      apiKey: 'test-key',
    };
    const result = await openWeatherMapSubProvider.fetch(config, metricCtx);

    expect(result.hourly).toBeDefined();
    expect(result.hourly!.length).toBeGreaterThanOrEqual(2);
    expect(result.hourly!.length).toBeLessThanOrEqual(8);
    // First list entry: dt 1700006400, temp 20.1, id 500 (rain)
    const first = result.hourly![0]!;
    expect(first.time).toBe(new Date(1700006400 * 1000).toISOString());
    expect(first.temp).toBe(20); // Math.round(20.1)
    expect(first.condition).toBe('rain');
    expect(first.icon).toBe('rainy');
  });

  it('throws when apiKey is missing', async () => {
    const config = { provider: 'openweathermap' as const, lat: 43.77, lon: 11.25 };
    await expect(openWeatherMapSubProvider.fetch(config, metricCtx)).rejects.toThrow('apiKey');
  });

  it('throws on API error response', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response('Unauthorized', { status: 401 }),
    ) as typeof globalThis.fetch;

    const config = {
      provider: 'openweathermap' as const,
      lat: 43.77,
      lon: 11.25,
      apiKey: 'bad-key',
    };
    await expect(openWeatherMapSubProvider.fetch(config, metricCtx)).rejects.toThrow('401');
  });
});

// ─── MET Norway Sub-Provider ──────────────────────────────────────────────────

describe('metNoSubProvider', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('extracts temperature and wind from fixture (metric)', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
    };
    const result = await metNoSubProvider.fetch(config, metricCtx);

    // First timeseries entry: air_temperature 18.5
    expect(result.temperature).toBe(19); // Math.round(18.5)
    expect(result.humidity).toBe(62);
    expect(result.windSpeed).toBe(4.2);
    expect(result.windDirection).toBe(225);
    expect(result.unitSystem).toBe('metric');
  });

  it('converts to imperial units when requested', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
    };
    const result = await metNoSubProvider.fetch(config, imperialCtx);

    // 18.5°C -> Fahrenheit: Math.round(18.5 * 9/5 + 32) = Math.round(65.3) = 65
    expect(result.temperature).toBe(65);
    expect(result.unitSystem).toBe('imperial');
    // Wind: 4.2 m/s -> mph: Math.round(4.2 * 2.237 * 10) / 10 = 9.4
    expect(result.windSpeed).toBe(9.4);
  });

  it('normalizes MET Norway condition symbols', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
    };
    const result = await metNoSubProvider.fetch(config, metricCtx);

    // First entry symbol_code: "partlycloudy_day" -> "cloudy"
    expect(result.condition).toBe('cloudy');
    expect(result.icon).toBe('cloud');
  });

  it('parses forecast entries (skipping today)', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
    };
    const result = await metNoSubProvider.fetch(config, metricCtx);

    // Fixture has today (2025-07-15) + 2 future days (2025-07-16, 2025-07-17)
    expect(result.forecast.length).toBeGreaterThanOrEqual(2);
    const day16 = result.forecast.find((f) => f.date === '2025-07-16');
    expect(day16).toBeDefined();
    expect(day16!.tempMin).toBe(12);
    expect(day16!.tempMax).toBe(20);
    expect(day16!.condition).toBe('rain'); // rain_day
  });

  it('builds a rolling hourly strip from the timeseries', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
    };
    const result = await metNoSubProvider.fetch(config, metricCtx);

    expect(result.hourly).toBeDefined();
    expect(result.hourly!.length).toBeGreaterThanOrEqual(1);
    // First timeseries entry: 2025-07-15T12:00:00Z, 18.5°C, partlycloudy_day → cloudy
    const first = result.hourly![0]!;
    expect(first.time).toBe('2025-07-15T12:00:00Z');
    expect(first.temp).toBe(19); // Math.round(18.5)
    expect(first.condition).toBe('cloudy');
    expect(first.icon).toBe('cloud');
  });

  it('converts hourly temps to imperial when requested', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'test-app/1.0',
    };
    const result = await metNoSubProvider.fetch(config, imperialCtx);

    // 18.5°C → 65°F
    expect(result.hourly![0]!.temp).toBe(65);
  });

  it('sends User-Agent header', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    const mockFn = mockFetchResponses(responses);
    globalThis.fetch = mockFn as unknown as typeof globalThis.fetch;

    const config = {
      provider: 'metno' as const,
      lat: 43.77,
      lon: 11.25,
      userAgent: 'my-dashboard/2.0 contact@example.com',
    };
    await metNoSubProvider.fetch(config, metricCtx);

    expect(mockFn).toHaveBeenCalledWith(
      expect.stringContaining('api.met.no'),
      expect.objectContaining({
        headers: { 'User-Agent': 'my-dashboard/2.0 contact@example.com' },
      }),
    );
  });

  it('throws on API error response', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response('Service Unavailable', { status: 503 }),
    ) as typeof globalThis.fetch;

    const config = { provider: 'metno' as const, lat: 43.77, lon: 11.25 };
    await expect(metNoSubProvider.fetch(config, metricCtx)).rejects.toThrow('503');
  });
});

// ─── Weather Provider (top-level dispatcher) ─────────────────────────────────

describe('weatherProvider', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('has type "weather"', () => {
    expect(weatherProvider.type).toBe('weather');
  });

  it('dispatches to OpenWeatherMap sub-provider', async () => {
    const responses = new Map<string, unknown>();
    responses.set('/weather?', owmCurrentFixture);
    responses.set('/forecast?', owmForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = {
      provider: 'openweathermap' as const,
      lat: 43.77,
      lon: 11.25,
      apiKey: 'test-key',
    };
    const result = await weatherProvider.fetch(config, metricCtx);

    expect(result.temperature).toBe(23);
    expect(result.generatedAt).toBeDefined();
  });

  it('dispatches to MET Norway sub-provider', async () => {
    const responses = new Map<string, unknown>();
    responses.set('api.met.no', metnoForecastFixture);
    globalThis.fetch = mockFetchResponses(responses) as typeof globalThis.fetch;

    const config = { provider: 'metno' as const, lat: 43.77, lon: 11.25, userAgent: 'test/1.0' };
    const result = await weatherProvider.fetch(config, metricCtx);

    expect(result.temperature).toBe(19);
    expect(result.generatedAt).toBeDefined();
  });

  it('throws for unknown sub-provider', async () => {
    const config = { provider: 'unknown' as never, lat: 0, lon: 0 };
    await expect(weatherProvider.fetch(config, metricCtx)).rejects.toThrow(
      'Unknown weather sub-provider',
    );
  });

  it('renders HTML with temperature and icon', async () => {
    const data = {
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
      unitSystem: 'metric' as const,
      generatedAt: '2025-07-15T12:00:00Z',
      labels: {
        feelsLike: 'Feels like',
        humidity: 'Humidity',
        wind: 'Wind',
        today: 'Today',
        weekdaysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
        sunrise: 'Sunrise',
        sunset: 'Sunset',
        pressure: 'Pressure',
        compass: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'],
        airQuality: 'Air quality',
      },
    };

    const html = weatherProvider.render(data, {
      provider: 'openweathermap',
      lat: 0,
      lon: 0,
      apiKey: 'k',
    });

    expect(html).toContain('22°C');
    expect(html).toContain('cloud');
    expect(html).toContain('few clouds');
    expect(html).toContain('Feels like 20°C');
    expect(html).toContain('Humidity 55%');
    expect(html).toContain('18/24');
  });

  it('renders the hourly strip when forecastRange is 24h', () => {
    const data = {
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
      hourly: [
        { time: '2025-07-15T12:00:00Z', temp: 21, condition: 'clear', icon: 'sunny' },
        { time: '2025-07-15T15:00:00Z', temp: 23, condition: 'rain', icon: 'rainy' },
      ],
      unitSystem: 'metric' as const,
      generatedAt: '2025-07-15T12:00:00Z',
      labels: {
        feelsLike: 'Feels like',
        humidity: 'Humidity',
        wind: 'Wind',
        today: 'Today',
        weekdaysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
        sunrise: 'Sunrise',
        sunset: 'Sunset',
        pressure: 'Pressure',
        compass: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'],
        airQuality: 'Air quality',
      },
    };

    const html = weatherProvider.render(data, {
      provider: 'openweathermap',
      lat: 0,
      lon: 0,
      apiKey: 'k',
      forecastRange: '24h',
    });

    // Hourly temps are rendered with the unit label; the daily high/low is not.
    expect(html).toContain('21°C');
    expect(html).toContain('23°C');
    expect(html).not.toContain('18/24');
  });

  it('legacy "today" range behaves like 24h (hourly strip)', () => {
    const data = {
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
      hourly: [{ time: '2025-07-15T09:00:00Z', temp: 19, condition: 'clear', icon: 'sunny' }],
      unitSystem: 'metric' as const,
      generatedAt: '2025-07-15T12:00:00Z',
      labels: {
        feelsLike: 'Feels like',
        humidity: 'Humidity',
        wind: 'Wind',
        today: 'Today',
        weekdaysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
        sunrise: 'Sunrise',
        sunset: 'Sunset',
        pressure: 'Pressure',
        compass: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'],
        airQuality: 'Air quality',
      },
    };

    const html = weatherProvider.render(data, {
      provider: 'openweathermap',
      lat: 0,
      lon: 0,
      apiKey: 'k',
      forecastRange: 'today',
    });

    expect(html).toContain('19°C');
    expect(html).not.toContain('18/24');
  });
});
