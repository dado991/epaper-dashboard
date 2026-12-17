/**
 * Lightweight, dependency-free i18n layer for translated backend strings baked
 * into rendered widget output. A two-language, handful-of-strings surface does
 * not justify a runtime i18n library, so a typed strings map keyed by language
 * (with compile-time completeness checks) is used instead.
 *
 * Translated strings are resolved at fetch time — where `ProviderContext` is
 * available — and stored on the widget's data object, then rendered verbatim.
 */

export type Language = 'en' | 'it';

export interface Strings {
  weatherFeelsLike: string;
  weatherHumidity: string;
  weatherWind: string;
  weatherToday: string;
  /** Short weekday names indexed by JS `Date.getDay()` (0 = Sunday). */
  weatherWeekdaysShort: string[];
  weatherSunrise: string;
  weatherSunset: string;
  weatherPressure: string;
  /** 8-point compass abbreviations, N..NW clockwise (index 0 = N). */
  weatherCompass: string[];
  /** "Air quality" label for the weather air-quality section. */
  weatherAirQuality: string;
  /**
   * Localized OpenWeatherMap AQI category names, indexed by `aqi - 1`
   * (OWM AQI is 1–5: 1 = Good … 5 = Very Poor).
   */
  weatherAqiCategories: [string, string, string, string, string];
  countdownEventPassed: string;
  calendarAllDay: string;
  calendarNoEvents: string;
  immichNoMemories: string;
  /** Shown in place of a value when a Home Assistant entity has no state. */
  homeAssistantUnavailable: string;
  /** World Clocks day-relative label: the clock is a calendar day behind the Home_Clock. */
  worldClocksYesterday: string;
  /** World Clocks day-relative label: the clock is on the same calendar day as the Home_Clock. */
  worldClocksToday: string;
  /** World Clocks day-relative label: the clock is a calendar day ahead of the Home_Clock. */
  worldClocksTomorrow: string;
  /** Shown beside a clock configured with an invalid IANA time zone. */
  worldClocksInvalidZone: string;
  /** Finance: shown in place of a price when the API does not resolve a symbol. */
  financeUnavailable: string;
  /** Finance: label for the wallet total footer. */
  financeWallet: string;
  /** Finance: notice shown when the wallet total mixes currencies. */
  financeMixedCurrency: string;
  /**
   * Shown in a dashboard slot whose remote widget has not been fetched yet (a
   * dashboard preview or thumbnail never fetches; a device render does).
   */
  widgetNoData: string;
}

const STRINGS: Record<Language, Strings> = {
  en: {
    weatherFeelsLike: 'Feels like',
    weatherHumidity: 'Humidity',
    weatherWind: 'Wind',
    weatherToday: 'Today',
    weatherWeekdaysShort: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    weatherSunrise: 'Sunrise',
    weatherSunset: 'Sunset',
    weatherPressure: 'Pressure',
    weatherCompass: ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'],
    weatherAirQuality: 'Air quality',
    weatherAqiCategories: ['Good', 'Fair', 'Moderate', 'Poor', 'Very Poor'],
    countdownEventPassed: 'Event passed',
    calendarAllDay: 'All day',
    calendarNoEvents: 'No upcoming events',
    immichNoMemories: 'No memories on this day',
    homeAssistantUnavailable: 'Unavailable',
    worldClocksYesterday: 'Yesterday',
    worldClocksToday: 'Today',
    worldClocksTomorrow: 'Tomorrow',
    worldClocksInvalidZone: 'Invalid zone',
    financeUnavailable: 'Unavailable',
    financeWallet: 'Wallet',
    financeMixedCurrency: 'Mixed currencies',
    widgetNoData: 'No data yet. Assign this dashboard to a device for the first fetch.',
  },
  it: {
    weatherFeelsLike: 'Percepita',
    weatherHumidity: 'Umidità',
    weatherWind: 'Vento',
    weatherToday: 'Oggi',
    weatherWeekdaysShort: ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'],
    weatherSunrise: 'Alba',
    weatherSunset: 'Tramonto',
    weatherPressure: 'Pressione',
    weatherCompass: ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'],
    weatherAirQuality: 'Qualità aria',
    weatherAqiCategories: ['Buona', 'Discreta', 'Moderata', 'Scarsa', 'Molto scarsa'],
    countdownEventPassed: 'Evento passato',
    calendarAllDay: 'Tutto il giorno',
    calendarNoEvents: 'Nessun evento in programma',
    immichNoMemories: 'Nessun ricordo per questo giorno',
    homeAssistantUnavailable: 'Non disponibile',
    worldClocksYesterday: 'Ieri',
    worldClocksToday: 'Oggi',
    worldClocksTomorrow: 'Domani',
    worldClocksInvalidZone: 'Fuso non valido',
    financeUnavailable: 'Non disponibile',
    financeWallet: 'Portafoglio',
    financeMixedCurrency: 'Valute miste',
    widgetNoData:
      'Ancora nessun dato. Assegna questa dashboard a un dispositivo per il primo recupero.',
  },
};

/** Returns the string bundle for a language, falling back to English. */
export function strings(language: Language | undefined): Strings {
  return STRINGS[language ?? 'en'] ?? STRINGS.en;
}
