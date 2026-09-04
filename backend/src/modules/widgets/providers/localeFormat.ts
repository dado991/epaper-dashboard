export type Locale = 'en' | 'it';

/** Maps our locale value to a full BCP 47 tag Intl accepts well. */
export function bcp47(locale: Locale | undefined): string {
  return locale === 'it' ? 'it-IT' : 'en-US';
}

export function formatNumber(
  value: number,
  locale: Locale | undefined,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(bcp47(locale), options).format(value);
}

export function formatDateTime(
  date: Date,
  locale: Locale | undefined,
  options: Intl.DateTimeFormatOptions,
): string {
  return new Intl.DateTimeFormat(bcp47(locale), options).format(date);
}
