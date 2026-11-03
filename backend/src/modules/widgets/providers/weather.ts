import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { strings, type Language } from './i18n.js';

// ─── Config & Data Types ───────────────────────────────────────────────────────

/**
 * What forecast to show below the current conditions.
 * - `none`: current conditions only.
 * - `24h`: a rolling 24-hour, 3-hourly strip (time + icon + temp).
 * - `3day` / `5day`: daily strips (weekday/date + icon + high/low).
 *
 * `today` is a legacy alias for `24h`, kept so widgets saved before the rename
 * keep working; it is treated identically to `24h`.
 */
export type WeatherForecastRange = 'none' | '24h' | 'today' | '3day' | '5day';

/** How much per-item detail to render. */
export type WeatherDetailDensity = 'compact' | 'normal' | 'detailed';

/**
 * Overall layout of the widget.
 * - `standard`: the historical top-to-bottom column layout.
 * - `detailed-panel`: an e-paper "weather station" layout with a metrics grid
 *   and optional graph. Intended for LARGE slots (half/full screen); it will
 *   look cramped in a small quarter-slot.
 */
export type WeatherLayoutStyle = 'standard' | 'detailed-panel';

export interface WeatherConfig {
  provider: 'openweathermap' | 'metno' | 'openmeteo' | 'meteoam';
  lat: number;
  lon: number;
  /** OpenWeatherMap API key (required when provider === 'openweathermap'). */
  apiKey?: string;
  /**
   * Descriptive User-Agent, required by api.met.no's TOS and used as a courtesy
   * for the keyless Open-Meteo and MeteoAM requests too.
   */
  userAgent?: string;
  /**
   * Number of forecast days to render. Defaults to '5day' so widgets saved
   * before this option existed render exactly as they did before.
   */
  forecastRange?: WeatherForecastRange;
  /**
   * Detail density of the rendered widget. Defaults to 'normal', which matches
   * the historical output (current conditions + feels-like/humidity/wind line).
   */
  detailDensity?: WeatherDetailDensity;
  /**
   * Overall layout. Defaults to 'standard' (historical output). 'detailed-panel'
   * is intended for large slots.
   */
  layoutStyle?: WeatherLayoutStyle;
  /**
   * Show a location name / date header. For OpenWeatherMap the name is filled
   * automatically from the API; for MET Norway set `locationName` manually
   * (the MET API does not return a place name). Section hides if no name is
   * available. Default off.
   */
  showLocationName?: boolean;
  /**
   * Manual location label. Used as the header name for MET Norway, and
   * overrides the OpenWeatherMap-provided name when set.
   */
  locationName?: string;
  /**
   * Show sunrise/sunset times. OpenWeatherMap supplies these; MET Norway does
   * NOT in Phase A (needs a separate Sunrise API), so the section hides for
   * MET. Default off.
   */
  showSunTimes?: boolean;
  /** Show barometric pressure (both providers). Default off. */
  showPressure?: boolean;
  /**
   * Show a wind compass/rose dial using the current wind direction + speed
   * (both providers). Default off.
   */
  showWindCompass?: boolean;
  /**
   * Show a temperature-trend sparkline built from the daily forecast series
   * (both providers). Hides when fewer than two forecast days are available.
   * Default off.
   */
  showTempGraph?: boolean;
  /**
   * Show an air-quality badge (index + localized category). Only the
   * OpenWeatherMap sub-provider supplies this (via the Air Pollution API,
   * reusing the widget's existing key); MET Norway never populates it, so the
   * section auto-hides for MET. Default off.
   */
  showAirQuality?: boolean;
}

export interface WeatherForecastEntry {
  date: string; // ISO date (YYYY-MM-DD)
  tempMin: number;
  tempMax: number;
  condition: string;
  icon: string;
}

/** A single point in the rolling hourly (3-hourly) forecast strip. */
export interface WeatherHourlyEntry {
  /** ISO 8601 timestamp of this forecast point. */
  time: string;
  /** Temperature at this time, in the fetched unit system (already rounded). */
  temp: number;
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
  /**
   * Rolling hourly (3-hourly) forecast, ~next 24h. Built from data the
   * providers already return (OWM 3-hourly `/forecast`, MET hourly timeseries)
   * — no extra network calls. Empty/undefined for stale cached data that
   * predates this field; the render falls back to the daily strip.
   */
  hourly?: WeatherHourlyEntry[];
  unitSystem: 'metric' | 'imperial';
  generatedAt: string;
  /**
   * Provider-supplied place name, when available. OpenWeatherMap returns this
   * (`current.name`); MET Norway does not, so it is undefined for MET.
   */
  locationName?: string;
  /** Sunrise time as an ISO 8601 string, when the provider supplies it. */
  sunrise?: string;
  /** Sunset time as an ISO 8601 string, when the provider supplies it. */
  sunset?: string;
  /** Barometric pressure in `pressureUnit`, when available. */
  pressure?: number;
  /** Unit of {@link pressure}. 'hPa' for both providers in Phase A. */
  pressureUnit?: string;
  /**
   * Air-quality reading, when available. Only OpenWeatherMap populates this
   * (and only when `showAirQuality` is enabled); MET Norway never does. `aqi`
   * is the OWM index (1–5) and `category` is the localized category label
   * baked at fetch time from `strings(ctx.language)`. Optional so stale cached
   * data predating this field renders unchanged.
   */
  airQuality?: { aqi: number; category: string };
  /** Localized labels baked at fetch time from `strings(ctx.language)`. */
  labels: {
    feelsLike: string;
    humidity: string;
    wind: string;
    /** Label for the current day in the forecast strip (detailed density). */
    today: string;
    /** Short weekday names indexed by JS `Date.getDay()` (0 = Sunday). */
    weekdaysShort: string[];
    /** "Sunrise" label. */
    sunrise: string;
    /** "Sunset" label. */
    sunset: string;
    /** "Pressure" label. */
    pressure: string;
    /** 8-point compass abbreviations, N..NW clockwise (index 0 = N). */
    compass: string[];
    /** "Air quality" label. */
    airQuality: string;
  };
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
  if (base.includes('rain') || base.includes('heavyrain') || base.includes('lightrain'))
    return 'rain';
  if (base.includes('drizzle')) return 'drizzle';
  if (base.includes('fog')) return 'fog';
  if (base.includes('cloudy') || base.includes('partlycloudy') || base.includes('overcast'))
    return 'cloudy';
  if (base === 'clearsky' || base === 'fair') return 'clear';
  return 'cloudy';
}

/**
 * Normalizes an Open-Meteo WMO weather-interpretation code to a canonical
 * condition string. Codes follow the WMO 4677 table Open-Meteo documents for
 * its `weather_code` field (0 = clear … 95+ = thunderstorm).
 */
export function normalizeOpenMeteoCondition(code: number): string {
  if (code === 0) return 'clear';
  if (code === 1 || code === 2 || code === 3) return 'cloudy';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 57) return 'drizzle';
  if (code >= 61 && code <= 67) return 'rain';
  if (code >= 71 && code <= 77) return 'snow';
  if (code >= 80 && code <= 82) return 'rain';
  if (code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'thunderstorm';
  return 'cloudy';
}

/**
 * Normalizes a MeteoAM 2-digit icon code (e.g. '01', '31') to a canonical
 * condition string. Codes come from the Aeronautica Militare meteogram API;
 * the groupings mirror the community Home Assistant integration's mapping.
 */
export function normalizeMeteoAmCondition(icon: string): string {
  switch (icon) {
    case '01':
    case '02':
    case '31': // clear night — canonical set has no night variant
      return 'clear';
    case '03':
    case '13':
    case '14':
    case '32':
      return 'fog';
    case '04':
    case '05':
    case '06':
    case '07':
    case '34':
    case '35':
      return 'cloudy';
    case '08':
    case '09':
    case '15':
      return 'rain';
    case '10':
    case '17':
      return 'thunderstorm';
    case '11':
    case '12':
    case '16':
      return 'snow';
    default:
      return 'cloudy';
  }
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

// ─── Raw API Response Shapes ────────────────────────────────────────────────────
// Minimal structural types for the provider JSON payloads. They cover only the
// fields the parsers read; everything is optional so a missing/partial response
// narrows safely rather than throwing.

interface OwmWeatherItem {
  id?: number;
  description?: string;
}
interface OwmMain {
  temp?: number;
  feels_like?: number;
  humidity?: number;
  pressure?: number;
}
interface OwmCurrentResponse {
  name?: string;
  weather?: OwmWeatherItem[];
  main?: OwmMain;
  wind?: { speed?: number; deg?: number };
  sys?: { sunrise?: number; sunset?: number };
}
interface OwmForecastEntry {
  dt?: number;
  dt_txt?: string;
  main?: OwmMain;
  weather?: OwmWeatherItem[];
}
interface OwmForecastResponse {
  list?: OwmForecastEntry[];
}
interface OwmAirPollutionResponse {
  list?: { main?: { aqi?: number } }[];
}

interface MetNoInstantDetails {
  air_temperature?: number;
  relative_humidity?: number;
  wind_speed?: number;
  wind_from_direction?: number;
  air_pressure_at_sea_level?: number;
}
interface MetNoSummary {
  symbol_code?: string;
}
interface MetNoTimeseriesEntry {
  time?: string;
  data?: {
    instant?: { details?: MetNoInstantDetails };
    next_1_hours?: { summary?: MetNoSummary };
    next_6_hours?: { summary?: MetNoSummary };
  };
}
interface MetNoResponse {
  properties?: { timeseries?: MetNoTimeseriesEntry[] };
}

interface OpenMeteoResponse {
  current?: {
    temperature_2m?: number;
    apparent_temperature?: number;
    relative_humidity_2m?: number;
    weather_code?: number;
    wind_speed_10m?: number;
    wind_direction_10m?: number;
    surface_pressure?: number;
  };
  hourly?: {
    time?: string[];
    temperature_2m?: number[];
    weather_code?: number[];
  };
  daily?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    sunrise?: string[];
    sunset?: string[];
  };
}

interface MeteoAmStat {
  localDate?: string;
  maxCelsius?: number;
  minCelsius?: number;
  icon?: string;
}
interface MeteoAmResponse {
  timeseries?: string[];
  paramlist?: string[];
  datasets?: Record<string, Record<string, Record<string, unknown>>>;
  extrainfo?: { stats?: MeteoAmStat[] };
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
    const current = (await currentRes.json()) as OwmCurrentResponse;

    // Fetch forecast (5-day / 3-hour)
    const forecastUrl = `${baseUrl}/forecast?lat=${config.lat}&lon=${config.lon}&appid=${config.apiKey}&units=${units}&lang=${owmLang(ctx.language)}`;
    const forecastRes = await fetch(forecastUrl);
    if (!forecastRes.ok) {
      throw new Error(`OpenWeatherMap forecast API error: ${forecastRes.status}`);
    }
    const forecastData = (await forecastRes.json()) as OwmForecastResponse;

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

    // Rolling ~24h hourly strip. OWM's /forecast is already 3-hourly, so the
    // first 8 entries cover the next 24 hours. No extra network call.
    const hourly: WeatherHourlyEntry[] = [];
    for (const entry of forecastData.list ?? []) {
      if (hourly.length >= 8) break;
      const time =
        typeof entry.dt === 'number' ? new Date(entry.dt * 1000).toISOString() : undefined;
      if (!time) continue;
      const cond = normalizeOwmCondition(entry.weather?.[0]?.id ?? 800);
      hourly.push({
        time,
        temp: Math.round(entry.main?.temp ?? 0),
        condition: cond,
        icon: conditionToIcon(cond),
      });
    }

    // ── Optional air quality ────────────────────────────────────────────────
    // Only when explicitly enabled. Wrapped so any failure (non-2xx, network
    // error, missing/invalid aqi) leaves `airQuality` undefined and the core
    // weather data intact — this call must never fail the whole widget (Req 6.5).
    let airQuality: { aqi: number; category: string } | undefined;
    if (config.showAirQuality) {
      try {
        const airUrl = `${baseUrl}/air_pollution?lat=${config.lat}&lon=${config.lon}&appid=${config.apiKey}`;
        const airRes = await fetch(airUrl);
        if (airRes.ok) {
          const airData = (await airRes.json()) as OwmAirPollutionResponse;
          const aqi = airData?.list?.[0]?.main?.aqi;
          if (typeof aqi === 'number' && Number.isInteger(aqi) && aqi >= 1 && aqi <= 5) {
            const categories = strings(ctx.language).weatherAqiCategories;
            const category = categories[aqi - 1] ?? '';
            airQuality = { aqi, category };
          }
        }
      } catch {
        // Swallow: air quality is a best-effort enhancement and must never
        // fail the core weather fetch.
        airQuality = undefined;
      }
    }

    return {
      temperature: Math.round(current.main?.temp ?? 0),
      feelsLike: Math.round(current.main?.feels_like ?? 0),
      humidity: current.main?.humidity ?? 0,
      windSpeed:
        ctx.unitSystem === 'imperial'
          ? Math.round((current.wind?.speed ?? 0) * 10) / 10
          : Math.round((current.wind?.speed ?? 0) * 10) / 10,
      windDirection: current.wind?.deg ?? 0,
      condition,
      icon: conditionToIcon(condition),
      description: current.weather?.[0]?.description ?? '',
      forecast,
      hourly,
      unitSystem: ctx.unitSystem,
      generatedAt: new Date().toISOString(),
      // Phase A extras (no extra network calls — all from the current payload).
      ...(typeof current.name === 'string' && current.name.length > 0
        ? { locationName: current.name }
        : {}),
      ...(typeof current.sys?.sunrise === 'number'
        ? { sunrise: new Date(current.sys.sunrise * 1000).toISOString() }
        : {}),
      ...(typeof current.sys?.sunset === 'number'
        ? { sunset: new Date(current.sys.sunset * 1000).toISOString() }
        : {}),
      ...(typeof current.main?.pressure === 'number'
        ? { pressure: Math.round(current.main.pressure), pressureUnit: 'hPa' }
        : {}),
      ...(airQuality ? { airQuality } : {}),
      labels: (() => {
        const s = strings(ctx.language);
        return {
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
        };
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
    const data = (await res.json()) as MetNoResponse;

    const timeseries: MetNoTimeseriesEntry[] = data.properties?.timeseries ?? [];
    if (timeseries.length === 0) {
      throw new Error('MET Norway returned no timeseries data');
    }

    // Current conditions from first entry (length checked above, so index 0 exists).
    const now = timeseries[0]!;
    const instant = now.data?.instant?.details ?? {};
    const next1h = now.data?.next_1_hours ?? {};
    const symbolCode: string =
      next1h?.summary?.symbol_code ?? now.data?.next_6_hours?.summary?.symbol_code ?? 'cloudy';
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
      const sym =
        entry.data?.next_1_hours?.summary?.symbol_code ??
        entry.data?.next_6_hours?.summary?.symbol_code;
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

    // Rolling ~24h hourly strip. MET's timeseries is hourly, so take every 3rd
    // entry to get 3-hourly steps (8 steps = 24h). No extra network call.
    const hourly: WeatherHourlyEntry[] = [];
    for (let i = 0; i < timeseries.length && hourly.length < 8; i += 3) {
      const entry = timeseries[i];
      const time = entry?.time;
      const tempC = entry?.data?.instant?.details?.air_temperature;
      if (!entry || typeof time !== 'string' || tempC == null) continue;
      const sym =
        entry.data?.next_1_hours?.summary?.symbol_code ??
        entry.data?.next_6_hours?.summary?.symbol_code ??
        'cloudy';
      const cond = normalizeMetNoCondition(sym);
      const temp = ctx.unitSystem === 'imperial' ? celsiusToFahrenheit(tempC) : Math.round(tempC);
      hourly.push({ time, temp, condition: cond, icon: conditionToIcon(cond) });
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
      hourly,
      unitSystem: ctx.unitSystem,
      generatedAt: new Date().toISOString(),
      // Phase A extra: pressure (hPa). MET does not return a place name, and
      // sunrise/sunset need MET's separate Sunrise API (Phase B), so both are
      // intentionally omitted here — the render sections auto-hide.
      ...(typeof instant.air_pressure_at_sea_level === 'number'
        ? { pressure: Math.round(instant.air_pressure_at_sea_level), pressureUnit: 'hPa' }
        : {}),
      labels: (() => {
        const s = strings(ctx.language);
        return {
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
        };
      })(),
    };
  },
};

// ─── Open-Meteo Sub-Provider ────────────────────────────────────────────────────

/**
 * Localized description for a canonical condition string, reusing the
 * canonical-keyed MET condition table (shared across keyless providers). Falls
 * back to a capitalized form of the canonical key when unmapped.
 */
export function canonicalConditionDescription(canonical: string, language: Language): string {
  const table = MET_CONDITION_STRINGS[language] ?? MET_CONDITION_STRINGS.en;
  return table[canonical] ?? canonical.charAt(0).toUpperCase() + canonical.slice(1);
}

/** Builds the localized labels block shared by every sub-provider. */
function buildLabels(language: Language): WeatherData['labels'] {
  const s = strings(language);
  return {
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
  };
}

export const openMeteoSubProvider: WeatherSubProvider = {
  name: 'openmeteo',

  async fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData> {
    const imperial = ctx.unitSystem === 'imperial';
    // Request in the target unit system directly so no manual conversion is
    // needed. Wind is always requested in m/s to match the internal convention;
    // the render layer converts to mph for display when imperial.
    const tempUnit = imperial ? 'fahrenheit' : 'celsius';
    const params = new URLSearchParams({
      latitude: String(config.lat),
      longitude: String(config.lon),
      current:
        'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,wind_direction_10m,surface_pressure',
      hourly: 'temperature_2m,weather_code',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset',
      temperature_unit: tempUnit,
      wind_speed_unit: 'ms',
      timezone: ctx.timezone || 'auto',
      forecast_days: '6',
    });
    const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;

    const res = await fetch(url, {
      headers: config.userAgent ? { 'User-Agent': config.userAgent } : {},
    });
    if (!res.ok) {
      throw new Error(`Open-Meteo API error: ${res.status}`);
    }
    const data = (await res.json()) as OpenMeteoResponse;

    const cur = data.current ?? {};
    const condition = normalizeOpenMeteoCondition(Number(cur.weather_code ?? 0));

    const windToDisplay = (ms: number): number =>
      imperial ? msToMph(ms) : Math.round(ms * 10) / 10;

    // ── Daily forecast (skip today; take the next up-to-5 days) ─────────────
    const daily = data.daily ?? {};
    const dTimes: string[] = daily.time ?? [];
    const dMax: number[] = daily.temperature_2m_max ?? [];
    const dMin: number[] = daily.temperature_2m_min ?? [];
    const dCode: number[] = daily.weather_code ?? [];
    const today = dTimes[0];
    const forecast: WeatherForecastEntry[] = [];
    for (let i = 0; i < dTimes.length && forecast.length < 5; i++) {
      const date = dTimes[i];
      if (!date || date === today) continue;
      const cond = normalizeOpenMeteoCondition(Number(dCode[i] ?? 0));
      forecast.push({
        date,
        tempMin: Math.round(dMin[i] ?? 0),
        tempMax: Math.round(dMax[i] ?? 0),
        condition: cond,
        icon: conditionToIcon(cond),
      });
    }

    // ── Rolling ~24h hourly strip: next 8 points at 3-hour steps ────────────
    const hourlyBlock = data.hourly ?? {};
    const hTimes: string[] = hourlyBlock.time ?? [];
    const hTemp: number[] = hourlyBlock.temperature_2m ?? [];
    const hCode: number[] = hourlyBlock.weather_code ?? [];
    const nowMs = Date.now();
    // Find the first future (or current) hour so the strip starts around "now".
    let startIdx = hTimes.findIndex((t) => new Date(t).getTime() >= nowMs);
    if (startIdx < 0) startIdx = 0;
    const hourly: WeatherHourlyEntry[] = [];
    for (let i = startIdx; i < hTimes.length && hourly.length < 8; i += 3) {
      const time = hTimes[i];
      if (!time) continue;
      const cond = normalizeOpenMeteoCondition(Number(hCode[i] ?? 0));
      hourly.push({
        time: new Date(time).toISOString(),
        temp: Math.round(hTemp[i] ?? 0),
        condition: cond,
        icon: conditionToIcon(cond),
      });
    }

    return {
      temperature: Math.round(cur.temperature_2m ?? 0),
      feelsLike: Math.round(cur.apparent_temperature ?? cur.temperature_2m ?? 0),
      humidity: Math.round(cur.relative_humidity_2m ?? 0),
      windSpeed: windToDisplay(cur.wind_speed_10m ?? 0),
      windDirection: Math.round(cur.wind_direction_10m ?? 0),
      condition,
      icon: conditionToIcon(condition),
      description: canonicalConditionDescription(condition, ctx.language),
      forecast,
      hourly,
      unitSystem: ctx.unitSystem,
      generatedAt: new Date().toISOString(),
      // Open-Meteo does not return a place name; sunrise/sunset come from the
      // daily block (first entry = today).
      ...(typeof daily.sunrise?.[0] === 'string'
        ? { sunrise: new Date(daily.sunrise[0]).toISOString() }
        : {}),
      ...(typeof daily.sunset?.[0] === 'string'
        ? { sunset: new Date(daily.sunset[0]).toISOString() }
        : {}),
      ...(typeof cur.surface_pressure === 'number'
        ? { pressure: Math.round(cur.surface_pressure), pressureUnit: 'hPa' }
        : {}),
      labels: buildLabels(ctx.language),
    };
  },
};

// ─── MeteoAM (Aeronautica Militare) Sub-Provider ────────────────────────────────

export const meteoAmSubProvider: WeatherSubProvider = {
  name: 'meteoam',

  async fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData> {
    const url = `https://api.meteoam.it/deda-meteograms/api/GetMeteogram/preset1/${config.lat},${config.lon}`;
    const res = await fetch(url, {
      headers: config.userAgent ? { 'User-Agent': config.userAgent } : {},
    });
    if (!res.ok) {
      throw new Error(`MeteoAM API error: ${res.status}`);
    }
    const data = (await res.json()) as MeteoAmResponse;

    // The API returns a column-oriented dataset: `paramlist` names each series,
    // `timeseries` holds the ISO timestamps, and `datasets["0"][paramIdx][timeIdx]`
    // holds the value. All temperatures are Celsius, wind (`wspd`) is m/s,
    // pressure (`pmsl`) is hPa.
    const paramlist: string[] = data.paramlist ?? [];
    const timeseries: string[] = data.timeseries ?? [];
    const dataset: Record<string, Record<string, unknown>> = data.datasets?.['0'] ?? {};
    if (paramlist.length === 0 || timeseries.length === 0) {
      throw new Error('MeteoAM returned no timeseries data');
    }

    const idx = (name: string): number => paramlist.indexOf(name);
    const valueAt = (name: string, t: number): number | undefined => {
      const pi = idx(name);
      if (pi < 0) return undefined;
      const raw = dataset[String(pi)]?.[String(t)];
      const num = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(num) ? num : undefined;
    };
    const iconAt = (t: number): string => {
      const pi = idx('icon');
      const raw = pi >= 0 ? dataset[String(pi)]?.[String(t)] : undefined;
      return typeof raw === 'string' ? raw : String(raw ?? '');
    };

    // Current conditions: the entry at (or just before) "now"; fall back to the
    // first timestep for stale/edge data.
    const nowMs = Date.now();
    let currentIdx = 0;
    for (let t = 0; t < timeseries.length; t++) {
      const ts = new Date(timeseries[t] ?? '').getTime();
      if (Number.isFinite(ts) && ts <= nowMs) currentIdx = t;
    }

    const imperial = ctx.unitSystem === 'imperial';
    const curTempC = valueAt('2t', currentIdx) ?? 0;
    const curWindMs = valueAt('wspd', currentIdx) ?? 0;
    const condition = normalizeMeteoAmCondition(iconAt(currentIdx));

    // ── Rolling ~24h hourly strip: from "now", 3-hour steps, up to 8 points ──
    const hourly: WeatherHourlyEntry[] = [];
    for (let t = currentIdx; t < timeseries.length && hourly.length < 8; t += 3) {
      const time = timeseries[t];
      const tempC = valueAt('2t', t);
      if (!time || tempC == null) continue;
      const cond = normalizeMeteoAmCondition(iconAt(t));
      hourly.push({
        time: new Date(time).toISOString(),
        temp: imperial ? celsiusToFahrenheit(tempC) : Math.round(tempC),
        condition: cond,
        icon: conditionToIcon(cond),
      });
    }

    // ── Daily forecast from extrainfo.stats (skip today; up to 5 days) ──────
    const stats: MeteoAmStat[] = data.extrainfo?.stats ?? [];
    const todayDate = new Date().toISOString().slice(0, 10);
    const forecast: WeatherForecastEntry[] = [];
    for (const s of stats) {
      if (forecast.length >= 5) break;
      const date = typeof s.localDate === 'string' ? s.localDate.slice(0, 10) : undefined;
      if (!date || date === todayDate) continue;
      const maxC = Number(s.maxCelsius);
      const minC = Number(s.minCelsius);
      // Skip days with missing/invalid min/max so the strip never shows NaN.
      if (!Number.isFinite(maxC) || !Number.isFinite(minC)) continue;
      const cond = normalizeMeteoAmCondition(String(s.icon ?? ''));
      forecast.push({
        date,
        tempMin: imperial ? celsiusToFahrenheit(minC) : Math.round(minC),
        tempMax: imperial ? celsiusToFahrenheit(maxC) : Math.round(maxC),
        condition: cond,
        icon: conditionToIcon(cond),
      });
    }

    const pressure = valueAt('pmsl', currentIdx);

    return {
      temperature: imperial ? celsiusToFahrenheit(curTempC) : Math.round(curTempC),
      feelsLike: imperial ? celsiusToFahrenheit(curTempC) : Math.round(curTempC),
      humidity: Math.round(valueAt('r', currentIdx) ?? 0),
      windSpeed: imperial ? msToMph(curWindMs) : Math.round(curWindMs * 10) / 10,
      windDirection: Math.round(valueAt('wdir', currentIdx) ?? 0),
      condition,
      icon: conditionToIcon(condition),
      description: canonicalConditionDescription(condition, ctx.language),
      forecast,
      hourly,
      unitSystem: ctx.unitSystem,
      generatedAt: new Date().toISOString(),
      // MeteoAM does not return a place name or sunrise/sunset in this payload,
      // so those sections auto-hide (same as MET Norway).
      ...(pressure != null ? { pressure: Math.round(pressure), pressureUnit: 'hPa' } : {}),
      labels: buildLabels(ctx.language),
    };
  },
};

// ─── Sub-Provider Registry ─────────────────────────────────────────────────────

const subProviders = new Map<string, WeatherSubProvider>();
subProviders.set('openweathermap', openWeatherMapSubProvider);
subProviders.set('metno', metNoSubProvider);
subProviders.set('openmeteo', openMeteoSubProvider);
subProviders.set('meteoam', meteoAmSubProvider);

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
  dataPolicy: 'remote',
  // Only the OpenWeatherMap backend enforces a daily request quota; MET Norway,
  // Open-Meteo and MeteoAM do not.
  dailyQuota(config: WeatherConfig): boolean {
    return config.provider === 'openweathermap';
  },

  async fetch(config: WeatherConfig, ctx: ProviderContext): Promise<WeatherData> {
    const sub = subProviders.get(config.provider);
    if (!sub) {
      throw new Error(`Unknown weather sub-provider: ${config.provider}`);
    }
    return sub.fetch(config, ctx);
  },

  render(data: WeatherData, config: WeatherConfig): HtmlFragment {
    const unitLabel = data.unitSystem === 'imperial' ? '°F' : '°C';
    const windUnit = data.unitSystem === 'imperial' ? 'mph' : 'm/s';

    // English fallback for stale cached data that predates newer label fields.
    const fallback = strings('en');
    const cached = data.labels;
    const labels = {
      feelsLike: cached?.feelsLike ?? fallback.weatherFeelsLike,
      humidity: cached?.humidity ?? fallback.weatherHumidity,
      wind: cached?.wind ?? fallback.weatherWind,
      today: cached?.today ?? fallback.weatherToday,
      weekdaysShort: cached?.weekdaysShort ?? fallback.weatherWeekdaysShort,
      sunrise: cached?.sunrise ?? fallback.weatherSunrise,
      sunset: cached?.sunset ?? fallback.weatherSunset,
      pressure: cached?.pressure ?? fallback.weatherPressure,
      compass: cached?.compass ?? fallback.weatherCompass,
      airQuality: cached?.airQuality ?? fallback.weatherAirQuality,
    };

    // Defaults preserve the historical output for widgets saved before these
    // options existed: full 5-day strip at 'normal' density, 'standard' layout.
    const range: WeatherForecastRange = config?.forecastRange ?? '5day';
    const density: WeatherDetailDensity = config?.detailDensity ?? 'normal';
    const layout: WeatherLayoutStyle = config?.layoutStyle ?? 'standard';

    // '24h' (and legacy 'today') → rolling 3-hourly strip; '3day'/'5day' →
    // that many daily cards; 'none' → no strip.
    const isHourlyRange = range === '24h' || range === 'today';
    const dayCount = range === '3day' ? 3 : range === '5day' ? 5 : 0;
    const forecastDays = data.forecast.slice(0, dayCount);
    const hourlyPoints = data.hourly ?? [];

    // ── Header (icon + big temp + optional location/date) ──────────────────
    const tempFontSize = density === 'compact' ? '40px' : '32px';
    const iconFontSize = density === 'compact' ? '56px' : '48px';
    const descHtml =
      density === 'compact'
        ? ''
        : `<div style="font-size:13px">${escapeHtml(data.description)}</div>`;

    // Location/date header — resolves the name from config override → provider.
    // Section hides when no name is available (e.g. MET without locationName).
    const resolvedName =
      (config?.locationName && config.locationName.trim()) || data.locationName || '';
    const locationHtml =
      config?.showLocationName && resolvedName
        ? `<div style="text-align:right;line-height:1.2">` +
          `<div style="font-size:16px;font-weight:bold">${escapeHtml(resolvedName)}</div>` +
          `<div style="font-size:12px">${escapeHtml(formatHeaderDate(data.generatedAt, labels))}</div>` +
          `</div>`
        : '';

    const conditionsHtml =
      `<div style="display:flex;align-items:center;gap:12px">` +
      `<span class="material-symbols" style="font-size:${iconFontSize}">${escapeHtml(data.icon)}</span>` +
      `<div>` +
      `<div style="font-size:${tempFontSize};font-weight:bold">${data.temperature}${unitLabel}</div>` +
      descHtml +
      `</div>` +
      `</div>`;

    const headerHtml = locationHtml
      ? `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:8px">${conditionsHtml}${locationHtml}</div>`
      : `<div style="margin-bottom:8px">${conditionsHtml}</div>`;

    // ── Primary metrics line (feels-like / humidity / wind [+ pressure]) ────
    // Hidden in 'compact'. Pressure appended when enabled and available.
    let metricsHtml = '';
    if (density !== 'compact') {
      const metricsFontSize = density === 'detailed' ? '13px' : '12px';
      const metricsGap = density === 'detailed' ? '10px' : '6px';
      const parts = [
        `<span>${escapeHtml(labels.feelsLike)} ${data.feelsLike}${unitLabel}</span>`,
        `<span>${escapeHtml(labels.humidity)} ${data.humidity}%</span>`,
        `<span>${escapeHtml(labels.wind)} ${data.windSpeed} ${windUnit}</span>`,
      ];
      if (config?.showPressure && typeof data.pressure === 'number') {
        parts.push(
          `<span>${escapeHtml(labels.pressure)} ${data.pressure} ${escapeHtml(data.pressureUnit ?? 'hPa')}</span>`,
        );
      }
      metricsHtml =
        `<div style="display:flex;flex-wrap:wrap;gap:${metricsGap};font-size:${metricsFontSize};margin-bottom:8px">` +
        parts.join('<span>·</span>') +
        `</div>`;
    }

    // ── Sun times row (sunrise/sunset) — auto-hides when unavailable ────────
    const sunTimesHtml =
      config?.showSunTimes && (data.sunrise || data.sunset) ? buildSunTimesHtml(data, labels) : '';

    // ── Air-quality badge — auto-hides unless enabled AND data present ──────
    const airQualityHtml =
      config?.showAirQuality && data.airQuality ? buildAirQualityHtml(data, labels) : '';

    // ── Wind compass dial ───────────────────────────────────────────────────
    const compassHtml = config?.showWindCompass
      ? buildWindCompass(data.windSpeed, data.windDirection, windUnit, labels.compass)
      : '';

    // ── Temperature-trend graph (needs ≥2 forecast days) ────────────────────
    const graphHtml =
      config?.showTempGraph && data.forecast.length >= 2
        ? buildTempGraph(data.forecast, unitLabel)
        : '';

    // ── Forecast strip (hourly for the 24h range, else daily) ───────────────
    // The strip grows to fill the remaining vertical space so it doesn't leave
    // a large empty gap at the bottom of a big slot. When the 24h range is
    // selected but no hourly data is available (e.g. stale cache), fall back to
    // a single daily card so the widget still shows something.
    const forecastHtml = isHourlyRange
      ? hourlyPoints.length > 0
        ? buildHourlyStrip(hourlyPoints, unitLabel, labels)
        : buildForecastStrip(data.forecast.slice(0, 1), density, labels)
      : buildForecastStrip(forecastDays, density, labels);

    // ── Compose by layout ────────────────────────────────────────────────────
    if (layout === 'detailed-panel') {
      // A wider "weather station" arrangement: header on top, then a two-column
      // band (metrics + sun times on the left, compass on the right), then the
      // forecast strip, then the trend graph. Best on large slots.
      const leftColumn =
        `<div style="flex:1;min-width:0">` + metricsHtml + sunTimesHtml + airQualityHtml + `</div>`;
      const band =
        metricsHtml || sunTimesHtml || airQualityHtml || compassHtml
          ? `<div style="display:flex;gap:12px;align-items:flex-start;margin-bottom:8px">${leftColumn}${compassHtml}</div>`
          : '';
      return (
        `<div style="display:flex;flex-direction:column;height:100%;padding:8px;font-family:sans-serif">` +
        headerHtml +
        band +
        forecastHtml +
        graphHtml +
        `</div>`
      );
    }

    // 'standard' layout — historical column order, with new sections appended
    // in a sensible reading order beneath the existing content.
    return (
      `<div style="display:flex;flex-direction:column;height:100%;padding:8px;font-family:sans-serif">` +
      headerHtml +
      metricsHtml +
      sunTimesHtml +
      airQualityHtml +
      compassHtml +
      forecastHtml +
      graphHtml +
      `</div>`
    );
  },
};

/**
 * Builds the daily forecast strip. In 'detailed' density the date is shown as a
 * localized weekday; otherwise as MM-DD (historical behavior). Returns '' when
 * there are no days to show.
 */
function buildForecastStrip(
  forecastDays: WeatherForecastEntry[],
  density: WeatherDetailDensity,
  labels: WeatherData['labels'],
): string {
  if (forecastDays.length === 0) return '';
  // Larger icons here (and the flex:1 wrapper below) let the strip grow to fill
  // the remaining vertical space instead of leaving a big empty gap on a large
  // slot. 'compact' stays a touch smaller.
  const dayIconSize = density === 'compact' ? '24px' : '32px';
  const items = forecastDays
    .map((f) => {
      const dayLabel = density === 'detailed' ? weekdayLabel(f.date, labels) : f.date.slice(5);
      return (
        `<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:52px">` +
        `<div style="font-size:12px">${escapeHtml(dayLabel)}</div>` +
        `<span class="material-symbols" style="font-size:${dayIconSize}">${escapeHtml(f.icon)}</span>` +
        `<div style="font-size:13px">${f.tempMin}/${f.tempMax}</div>` +
        `</div>`
      );
    })
    .join('');
  return (
    `<div style="flex:1;display:flex;align-items:flex-start;gap:4px;overflow:hidden;border-top:1px solid #ccc;padding-top:6px">` +
    items +
    `</div>`
  );
}

/**
 * Builds the rolling hourly (3-hourly) strip used for the '24h' forecast range:
 * a row of columns each showing the local time (HH:MM), a condition icon, and
 * the temperature. Grows to fill the remaining vertical space.
 */
function buildHourlyStrip(
  hourly: WeatherHourlyEntry[],
  unitLabel: string,
  _labels: WeatherData['labels'],
): string {
  if (hourly.length === 0) return '';
  const items = hourly
    .map(
      (h) =>
        `<div style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;min-width:44px">` +
        `<div style="font-size:12px">${escapeHtml(formatTime(h.time))}</div>` +
        `<span class="material-symbols" style="font-size:28px">${escapeHtml(h.icon)}</span>` +
        `<div style="font-size:13px">${h.temp}${escapeHtml(unitLabel)}</div>` +
        `</div>`,
    )
    .join('');
  return (
    `<div style="flex:1;display:flex;align-items:flex-start;gap:2px;overflow:hidden;border-top:1px solid #ccc;padding-top:6px">` +
    items +
    `</div>`
  );
}

/** Sunrise/sunset row with icons and local-time (HH:MM) values. */
function buildSunTimesHtml(data: WeatherData, labels: WeatherData['labels']): string {
  const parts: string[] = [];
  if (data.sunrise) {
    parts.push(
      `<span style="display:inline-flex;align-items:center;gap:4px">` +
        `<span class="material-symbols" style="font-size:16px">wb_twilight</span>` +
        `${escapeHtml(labels.sunrise)} ${escapeHtml(formatTime(data.sunrise))}` +
        `</span>`,
    );
  }
  if (data.sunset) {
    parts.push(
      `<span style="display:inline-flex;align-items:center;gap:4px">` +
        `<span class="material-symbols" style="font-size:16px">bedtime</span>` +
        `${escapeHtml(labels.sunset)} ${escapeHtml(formatTime(data.sunset))}` +
        `</span>`,
    );
  }
  if (parts.length === 0) return '';
  return `<div style="display:flex;flex-wrap:wrap;gap:12px;font-size:12px;margin-bottom:8px">${parts.join('')}</div>`;
}

/**
 * Air-quality badge: a small bordered pill showing the AQI index and its
 * localized category (e.g. "AQI 2 · Fair"). Monochrome-friendly — black text
 * on a bordered pill, no color reliance. Returns '' when the reading is absent.
 */
function buildAirQualityHtml(data: WeatherData, labels: WeatherData['labels']): string {
  if (!data.airQuality) return '';
  const { aqi, category } = data.airQuality;
  const categoryPart = category ? ` · ${escapeHtml(category)}` : '';
  return (
    `<div style="margin-bottom:8px">` +
    `<span style="display:inline-flex;align-items:center;gap:4px;font-size:12px;` +
    `color:#000;border:1px solid #000;border-radius:10px;padding:2px 8px">` +
    `<span class="material-symbols" style="font-size:16px">air</span>` +
    `${escapeHtml(labels.airQuality)} ${aqi}${categoryPart}` +
    `</span>` +
    `</div>`
  );
}

/**
 * Renders a small wind compass/rose as inline SVG: a circle, N/E/S/W ticks, and
 * an arrow pointing FROM the wind's origin direction, with the speed in the
 * center. `directionDeg` is the meteorological "from" bearing (0 = from North).
 */
function buildWindCompass(
  speed: number,
  directionDeg: number,
  windUnit: string,
  compass: string[],
): string {
  const size = 96;
  const c = size / 2;
  const r = c - 10;
  // Arrow points toward where the wind is going (opposite of the "from" bearing).
  const toDeg = (directionDeg + 180) % 360;
  const rad = ((toDeg - 90) * Math.PI) / 180;
  const tipX = c + Math.cos(rad) * (r - 6);
  const tipY = c + Math.sin(rad) * (r - 6);
  const tailX = c - Math.cos(rad) * (r - 18);
  const tailY = c - Math.sin(rad) * (r - 18);
  const dirLabel = compass[Math.round(directionDeg / 45) % 8] ?? '';
  const round1 = (n: number) => Math.round(n * 10) / 10;

  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="flex:none" ` +
    `role="img" aria-label="Wind ${round1(speed)} ${windUnit} from ${escapeHtml(dirLabel)}">` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="#000" stroke-width="1.5"/>` +
    `<text x="${c}" y="10" text-anchor="middle" font-size="9">${escapeHtml(compass[0] ?? 'N')}</text>` +
    `<text x="${size - 4}" y="${c + 3}" text-anchor="end" font-size="9">${escapeHtml(compass[2] ?? 'E')}</text>` +
    `<text x="${c}" y="${size - 3}" text-anchor="middle" font-size="9">${escapeHtml(compass[4] ?? 'S')}</text>` +
    `<text x="4" y="${c + 3}" text-anchor="start" font-size="9">${escapeHtml(compass[6] ?? 'W')}</text>` +
    `<line x1="${round1(tailX)}" y1="${round1(tailY)}" x2="${round1(tipX)}" y2="${round1(tipY)}" ` +
    `stroke="#000" stroke-width="2.5"/>` +
    `<circle cx="${round1(tipX)}" cy="${round1(tipY)}" r="3" fill="#000"/>` +
    `<text x="${c}" y="${c - 1}" text-anchor="middle" font-size="13" font-weight="bold">${round1(speed)}</text>` +
    `<text x="${c}" y="${c + 11}" text-anchor="middle" font-size="8">${escapeHtml(windUnit)}</text>` +
    `</svg>`
  );
}

/**
 * Builds an inline-SVG temperature trend sparkline from the daily forecast
 * series, plotting each day's midpoint ((min+max)/2) as a polyline. Returns ''
 * when there are fewer than two points.
 */
function buildTempGraph(forecast: WeatherForecastEntry[], unitLabel: string): string {
  const points = forecast.map((f) => (f.tempMin + f.tempMax) / 2);
  if (points.length < 2) return '';

  const w = 220;
  const h = 60;
  const padX = 6;
  const padY = 8;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const stepX = (w - padX * 2) / (points.length - 1);

  const coords = points.map((p, i) => {
    const x = padX + i * stepX;
    const y = padY + (1 - (p - min) / span) * (h - padY * 2);
    return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
  });
  const polyline = coords.join(' ');
  const dots = coords
    .map((xy) => {
      const [x, y] = xy.split(',');
      return `<circle cx="${x}" cy="${y}" r="2" fill="#000"/>`;
    })
    .join('');

  return (
    `<div style="margin-top:6px;border-top:1px solid #ccc;padding-top:6px">` +
    `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" ` +
    `role="img" aria-label="Temperature trend">` +
    `<polyline points="${polyline}" fill="none" stroke="#000" stroke-width="1.5"/>` +
    dots +
    `<text x="${padX}" y="10" font-size="9">${Math.round(max)}${unitLabel}</text>` +
    `<text x="${padX}" y="${h - 2}" font-size="9">${Math.round(min)}${unitLabel}</text>` +
    `</svg>` +
    `</div>`
  );
}

/**
 * Localized short weekday label for an ISO date (YYYY-MM-DD). Returns the
 * "today" label when the date matches the current day; falls back to the raw
 * MM-DD slice if the date can't be parsed.
 */
function weekdayLabel(isoDate: string, labels: WeatherData['labels']): string {
  const parsed = new Date(`${isoDate}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return isoDate.slice(5);
  const now = new Date();
  if (
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate()
  ) {
    return labels.today;
  }
  return labels.weekdaysShort[parsed.getDay()] ?? isoDate.slice(5);
}

/** Formats an ISO timestamp as HH:MM (24h), or '' when unparseable. */
function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** Formats the header date as "Weekday, DD Month" using the localized weekdays. */
function formatHeaderDate(iso: string, labels: WeatherData['labels']): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const weekday = labels.weekdaysShort[d.getDay()] ?? '';
  const day = d.getDate();
  const month = d.getMonth() + 1;
  return `${weekday} ${day}/${month}`;
}
