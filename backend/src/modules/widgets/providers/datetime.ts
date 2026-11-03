import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { typographyToCss, type TypographyConfig } from './typography.js';
import dayjs from './dayjsSetup.js';

export interface DatetimeConfig extends TypographyConfig {
  /** New: dayjs format pattern (e.g. 'DD/MM/YYYY HH:mm') */
  formatPattern?: string;
  /** Legacy: 'date' | 'time' | 'datetime' — used only when formatPattern is absent */
  format?: 'date' | 'time' | 'datetime';
  locale?: string;
}

export interface DatetimeData {
  iso: string;
  formatted: string;
}

/**
 * Date/time widget provider. Resolves using the system clock and the
 * configured timezone without any external network call (Requirement 3.2).
 *
 * Resolution priority: formatPattern > legacy format.
 * When formatPattern is present, dayjs is used for formatting.
 * When only format is present, the existing Intl.DateTimeFormat logic applies.
 */
export const datetimeProvider: WidgetProvider<DatetimeConfig, DatetimeData> = {
  type: 'datetime',
  dataPolicy: 'computed',

  async fetch(config: DatetimeConfig, ctx: ProviderContext): Promise<DatetimeData> {
    const now = new Date();
    const tz = ctx.timezone ?? 'UTC';

    // formatPattern takes priority over legacy format (Requirement 9.5, 9.6)
    if (config.formatPattern) {
      // Apply the configured locale so dayjs produces localized month/day
      // names, keeping dayjs consistent with the Intl-based helpers under the
      // same ctx.locale value (Requirement 7.1, 7.3).
      const formatted = dayjs(now)
        .tz(tz)
        .locale(bcp47ToDayjs(ctx.locale))
        .format(config.formatPattern);
      return { iso: now.toISOString(), formatted };
    }

    // Legacy Intl.DateTimeFormat path for backward compatibility (Requirement 9.7)
    const locale = config.locale ?? 'en-US';
    const format = config.format ?? 'datetime';

    const options: Intl.DateTimeFormatOptions = { timeZone: tz };
    if (format === 'date' || format === 'datetime') {
      options.year = 'numeric';
      options.month = 'long';
      options.day = 'numeric';
    }
    if (format === 'time' || format === 'datetime') {
      options.hour = '2-digit';
      options.minute = '2-digit';
    }

    const formatted = new Intl.DateTimeFormat(locale, options).format(now);

    return { iso: now.toISOString(), formatted };
  },

  render(data: DatetimeData, config: DatetimeConfig): HtmlFragment {
    const style = typographyToCss(config);
    return `<time datetime="${data.iso}" style="${style}">${escapeHtml(data.formatted)}</time>`;
  },
};

/**
 * Maps our locale value to a dayjs locale key. dayjs uses short locale codes
 * (`'it'`, `'en'`) rather than full BCP 47 tags. `en` is dayjs's built-in
 * default; the Italian locale is registered in dayjsSetup.ts.
 */
function bcp47ToDayjs(locale: ProviderContext['locale'] | undefined): string {
  return locale === 'it' ? 'it' : 'en';
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
