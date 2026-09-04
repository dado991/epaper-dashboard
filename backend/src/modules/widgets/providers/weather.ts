import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { strings, type Language } from './i18n.js';

// ─── Config & Data Types ───────────────────────────────────────────────────────

export interface WeatherConfig {
  provider: 'openweathermap' | 'metno';
  lat: number;
  lon: number;
  /** OpenWeatherMap API key (required when provider === 'openweathermap'). */
  apiKey?: string;
  /** Descriptive User-Agent for api.met.no (required by their TOS). */
  userAgent?: string;
}

export interface WeatherForecastEntry {
  date: string; // ISO date (YYYY-MM-DD)
  tempMin: number;
  tempMax: number;
  condition: string;
  icon: string;
}

export interface WeatherData {
  temperature: number;
  feelsLike: number;
  humidity: number;
  windSpeed: number;
  windDirection: number;
  condition: string;
  icon: string;
  description: string;
  forecast: WeatherForecastEntry[];
  unitSystem: 'metric' | 'imperial';
  generatedAt: string;
  /** Localized labels baked at fetch time from `strings(ctx.language)`. */
  labels: { feelsLike: string; humidity: string; wind: string };
}

// ─── Sub-provider Interface ────────────────────────────────────────────────────

export interface WeatherSubProvider {
  name: string;
  fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData>;
}

// ─── Condition Normalization ───────────────────────────────────────────────────

/** Normalizes an OWM weather condition id to a canonical condition string. */
export function normalizeOwmCondition(id: number): string {
  if (id >= 200 && id < 300) return 'thunderstorm';
  if (id >= 300 && id < 400) return 'drizzle';
  if (id >= 500 && id < 600) return 'rain';
  if (id >= 600 && id < 700) return 'snow';
  if (id >= 700 && id < 800) return 'fog';
  if (id === 800) return 'clear';
  if (id > 800) return 'cloudy';
  return 'clear';
}

/** Normalizes MET Norway symbol_code to a canonical condition string. */
export function normalizeMetNoCondition(symbolCode: string): string {
  const base = symbolCode.replace(/_day|_night|_polartwilight/g, '');
  if (base.includes('thunder')) return 'thunderstorm';
  if (base.includes('sleet') || base.includes('snow')) return 'snow';
  if (base.includes('rain') || base.includes('heavyrain') || base.includes('lightrain')) return 'rain';
  if (base.includes('drizzle')) return 'drizzle';
  if (base.includes('fog')) return 'fog';
  if (base.includes('cloudy') || base.includes('partlycloudy') || base.includes('overcast')) return 'cloudy';
  if (base === 'clearsky' || base === 'fair') return 'clear';
  return 'cloudy';
}

/**
 * Language-keyed MET Norway condition descriptions, keyed by canonical
 * condition (the output of `normalizeMetNoCondition`).
 */
export const MET_CONDITION_STRINGS: Record<Language, Record<string, string>> = {
  en: {
    clear: 'Clear',
    cloudy: 'Cloudy',
    rain: 'Rain',
    drizzle: 'Drizzle',
    snow: 'Snow',
    thunderstorm: 'Thunderstorm',
    fog: 'Fog',
  },
  it: {
    clear: 'Sereno',
    cloudy: 'Nuvoloso',
    rain: 'Pioggia',
    drizzle: 'Pioggerella',
    snow: 'Neve',
    thunderstorm: 'Temporale',
    fog: 'Nebbia',
  },
};

/**
 * Fallback description derived from the raw MET symbol code, e.g.
 * 'partlycloudy_day' → 'Partlycloudy'. Returns 'Unknown' when the code is empty.
 */
export function deriveConditionFallback(symbolCode: string): string {
  const base = symbolCode
    .replace(/_day|_night|_polartwilight/g, '')
    .replace(/_/g, ' ')
    .trim();
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Unknown';
}

/**
 * Localized MET Norway condition description. Normalizes the symbol code to a
 * canonical condition, looks it up in the language map, and falls back to a
 * code-derived description when the canonical condition has no map entry.
 */
export function metConditionDescription(symbolCode: string, language: Language): string {
  const canonical = normalizeMetNoCondition(symbolCode);
  const table = MET_CONDITION_STRINGS[language] ?? MET_CONDITION_STRINGS.en;
  return table[canonical] ?? deriveConditionFallback(symbolCode);
}

/** Maps a language to the OpenWeatherMap `lang` request code. */
export function owmLang(language: Language): string {
  return language === 'it' ? 'it' : 'en';
}

/** Maps a canonical condition string to a Material Symbols icon name. */
export function conditionToIcon(condition: string): string {
  switch (condition) {
    case 'clear':
      return 'sunny';
    case 'cloudy':
      return 'cloud';
    case 'rain':
      return 'rainy';
    case 'drizzle':
      return 'grain';
    case 'snow':
      return 'weather_snowy';
    case 'thunderstorm':
      return 'thunderstorm';
    case 'fog':
      return 'foggy';
    default:
      return 'cloud';
  }
}

// ─── Unit Conversion Helpers ───────────────────────────────────────────────────

/** Convert Celsius to Fahrenheit. */
export function celsiusToFahrenheit(c: number): number {
  return Math.round((c * 9) / 5 + 32);
}

/** Convert m/s to mph. */
export function msToMph(ms: number): number {
  return Math.round(ms * 2.237 * 10) / 10;
}

// ─── OpenWeatherMap Sub-Provider ───────────────────────────────────────────────

export const openWeatherMapSubProvider: WeatherSubProvider = {
  name: 'openweathermap',

  async fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData> {
    if (!config.apiKey) {
      throw new Error('OpenWeatherMap requires an apiKey in widget config');
    }

    const units = ctx.unitSystem === 'imperial' ? 'imperial' : 'metric';
    const baseUrl = 'https://api.openweathermap.org/data/2.5';

    // Fetch current weather
    const currentUrl = `${baseUrl}/weather?lat=${config.lat}&lon=${config.lon}&appid=${config.apiKey}&units=${units}&lang=${owmLang(ctx.language)}`;
    const currentRes = await fetch(currentUrl);
    if (!currentRes.ok) {
      throw new Error(`OpenWeatherMap current weather API error: ${currentRes.status}`);
    }
    const current = (await currentRes.json()) as any;

    // Fetch forecast (5-day / 3-hour)
    const forecastUrl = `${baseUrl}/forecast?lat=${config.lat}&lon=${config.lon}&appid=${config.apiKey}&units=${units}&lang=${owmLang(ctx.language)}`;
    const forecastRes = await fetch(forecastUrl);
    if (!forecastRes.ok) {
      throw new Error(`OpenWeatherMap forecast API error: ${forecastRes.status}`);
    }
    const forecastData = (await forecastRes.json()) as any;

    // Parse current conditions
    const condition = normalizeOwmCondition(current.weather?.[0]?.id ?? 800);

    // Aggregate forecast into daily min/max
    const dailyMap = new Map<string, { temps: number[]; conditions: number[] }>();
    for (const entry of forecastData.list ?? []) {
      const date = entry.dt_txt?.split(' ')[0];
      if (!date) continue;
      if (!dailyMap.has(date)) {
        dailyMap.set(date, { temps: [], conditions: [] });
      }
      const day = dailyMap.get(date)!;
      day.temps.push(entry.main?.temp ?? 0);
      day.conditions.push(entry.weather?.[0]?.id ?? 800);
    }

    const forecast: WeatherForecastEntry[] = [];
    for (const [date, day] of dailyMap) {
      if (forecast.length >= 5) break;
      const tempMin = Math.round(Math.min(...day.temps));
      const tempMax = Math.round(Math.max(...day.temps));
      // Use most frequent condition (simplified: use first)
      const cond = normalizeOwmCondition(day.conditions[0] ?? 800);
      forecast.push({ date, tempMin, tempMax, condition: cond, icon: conditionToIcon(cond) });
    }

    return {
      temperature: Math.round(current.main?.temp ?? 0),
      feelsLike: Math.round(current.main?.feels_like ?? 0),
      humidity: current.main?.humidity ?? 0,
      windSpeed: ctx.unitSystem === 'imperial'
        ? Math.round((current.wind?.speed ?? 0) * 10) / 10
        : Math.round((current.wind?.speed ?? 0) * 10) / 10,
      windDirection: current.wind?.deg ?? 0,
      condition,
      icon: conditionToIcon(condition),
      description: current.weather?.[0]?.description ?? '',
      forecast,
      unitSystem: ctx.unitSystem,
      generatedAt: new Date().toISOString(),
      labels: (() => {
        const s = strings(ctx.language);
        return { feelsLike: s.weatherFeelsLike, humidity: s.weatherHumidity, wind: s.weatherWind };
      })(),
    };
  },
};

// ─── MET Norway Sub-Provider ───────────────────────────────────────────────────

export const metNoSubProvider: WeatherSubProvider = {
  name: 'metno',

  async fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData> {
    const userAgent = config.userAgent ?? 'epaper-dashboard/1.0';
    const url = `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${config.lat}&lon=${config.lon}`;

    const res = await fetch(url, {
      headers: { 'User-Agent': userAgent },
    });
    if (!res.ok) {
      throw new Error(`MET Norway API error: ${res.status}`);
    }
    const data = (await res.json()) as any;

    const timeseries: any[] = data.properties?.timeseries ?? [];
    if (timeseries.length === 0) {
      throw new Error('MET Norway returned no timeseries data');
    }

    // Current conditions from first entry
    const now = timeseries[0];
    const instant = now.data?.instant?.details ?? {};
    const next1h = now.data?.next_1_hours ?? {};
    const symbolCode: string = next1h?.summary?.symbol_code ?? now.data?.next_6_hours?.summary?.symbol_code ?? 'cloudy';
    const condition = normalizeMetNoCondition(symbolCode);

    // MET always returns metric (Celsius, m/s). Convert if needed.
    let temperature = Math.round(instant.air_temperature ?? 0);
    let feelsLike = Math.round(instant.air_temperature ?? 0); // MET doesn't have feels_like, approximate
    const windSpeedMs = instant.wind_speed ?? 0;
    let windSpeed = Math.round(windSpeedMs * 10) / 10;

    if (ctx.unitSystem === 'imperial') {
      temperature = celsiusToFahrenheit(instant.air_temperature ?? 0);
      feelsLike = celsiusToFahrenheit(instant.air_temperature ?? 0);
      windSpeed = msToMph(windSpeedMs);
    }

    // Aggregate forecast into daily entries
    const dailyMap = new Map<string, { temps: number[]; symbols: string[] }>();
    for (const entry of timeseries) {
      const date = entry.time?.split('T')[0];
      if (!date) continue;
      if (!dailyMap.has(date)) {
        dailyMap.set(date, { temps: [], symbols: [] });
      }
      const day = dailyMap.get(date)!;
      const temp = entry.data?.instant?.details?.air_temperature;
      if (temp != null) day.temps.push(temp);
      const sym = entry.data?.next_1_hours?.summary?.symbol_code
        ?? entry.data?.next_6_hours?.summary?.symbol_code;
      if (sym) day.symbols.push(sym);
    }

    const forecast: WeatherForecastEntry[] = [];
    const today = timeseries[0]?.time?.split('T')[0];
    for (const [date, day] of dailyMap) {
      if (date === today) continue; // skip today, already have current
      if (forecast.length >= 5) break;
      if (day.temps.length === 0) continue;

      let tempMin = Math.round(Math.min(...day.temps));
      let tempMax = Math.round(Math.max(...day.temps));
      if (ctx.unitSystem === 'imperial') {
        tempMin = celsiusToFahrenheit(Math.min(...day.temps));
        tempMax = celsiusToFahrenheit(Math.max(...day.temps));
      }

      const cond = normalizeMetNoCondition(day.symbols[0] ?? 'cloudy');
      forecast.push({ date, tempMin, tempMax, condition: cond, icon: conditionToIcon(cond) });
    }

    return {
      temperature,
      feelsLike,
      humidity: Math.round(instant.relative_humidity ?? 0),
      windSpeed,
      windDirection: Math.round(instant.wind_from_direction ?? 0),
      condition,
      icon: conditionToIcon(condition),
      description: metConditionDescription(symbolCode, ctx.language),
      forecast,
      unitSystem: ctx.unitSystem,
      generatedAt: new Date().toISOString(),
      labels: (() => {
        const s = strings(ctx.language);
        return { feelsLike: s.weatherFeelsLike, humidity: s.weatherHumidity, wind: s.weatherWind };
      })(),
    };
  },
};

// ─── Sub-Provider Registry ─────────────────────────────────────────────────────

const subProviders = new Map<string, WeatherSubProvider>();
subProviders.set('openweathermap', openWeatherMapSubProvider);
subProviders.set('metno', metNoSubProvider);

// ─── Weather Widget Provider ───────────────────────────────────────────────────

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const weatherProvider: WidgetProvider<WeatherConfig, WeatherData> = {
  type: 'weather',

  async fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData> {
    const sub = subProviders.get(config.provider);
    if (!sub) {
      throw new Error(`Unknown weather sub-provider: ${config.provider}`);
    }
    return sub.fetch(config, ctx);
  },

  render(data: WeatherData, _config: WeatherConfig): HtmlFragment {
    const unitLabel = data.unitSystem === 'imperial' ? '°F' : '°C';
    const windUnit = data.unitSystem === 'imperial' ? 'mph' : 'm/s';

    // English fallback for stale cached data that predates the `labels` field.
    const fallback = strings('en');
    const labels = data.labels ?? {
      feelsLike: fallback.weatherFeelsLike,
      humidity: fallback.weatherHumidity,
      wind: fallback.weatherWind,
    };

    const forecastHtml = data.forecast
      .slice(0, 5)
      .map(
        (f) =>
          `<div style="text-align:center;min-width:60px">` +
          `<div style="font-size:11px">${escapeHtml(f.date.slice(5))}</div>` +
          `<span class="material-symbols-outlined" style="font-size:18px">${escapeHtml(f.icon)}</span>` +
          `<div style="font-size:11px">${f.tempMin}/${f.tempMax}</div>` +
          `</div>`,
      )
      .join('');

    return (
      `<div style="display:flex;flex-direction:column;height:100%;padding:8px;font-family:sans-serif">` +
      `<div style="display:flex;align-items:center;gap:12px;margin-bottom:8px">` +
      `<span class="material-symbols-outlined" style="font-size:48px">${escapeHtml(data.icon)}</span>` +
      `<div>` +
      `<div style="font-size:32px;font-weight:bold">${data.temperature}${unitLabel}</div>` +
      `<div style="font-size:13px">${escapeHtml(data.description)}</div>` +
      `</div>` +
      `</div>` +
      `<div style="font-size:12px;margin-bottom:8px">` +
      `${escapeHtml(labels.feelsLike)} ${data.feelsLike}${unitLabel} · ` +
      `${escapeHtml(labels.humidity)} ${data.humidity}% · ` +
      `${escapeHtml(labels.wind)} ${data.windSpeed} ${windUnit}` +
      `</div>` +
      `<div style="display:flex;gap:4px;overflow:hidden;border-top:1px solid #ccc;padding-top:6px">` +
      forecastHtml +
      `</div>` +
      `</div>`
    );
  },
};
