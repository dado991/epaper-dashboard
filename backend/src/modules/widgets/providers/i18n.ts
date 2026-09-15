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
  countdownEventPassed: string;
  calendarAllDay: string;
  calendarNoEvents: string;
  immichNoMemories: string;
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
    countdownEventPassed: 'Event passed',
    calendarAllDay: 'All day',
    calendarNoEvents: 'No upcoming events',
    immichNoMemories: 'No memories on this day',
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
    countdownEventPassed: 'Evento passato',
    calendarAllDay: 'Tutto il giorno',
    calendarNoEvents: 'Nessun evento in programma',
    immichNoMemories: 'Nessun ricordo per questo giorno',
  },
};

/** Returns the string bundle for a language, falling back to English. */
export function strings(language: Language | undefined): Strings {
  return STRINGS[language ?? 'en'] ?? STRINGS.en;
}
