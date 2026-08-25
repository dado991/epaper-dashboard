import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

export interface DatetimeConfig {
  /** Intl.DateTimeFormat format options subset. */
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
 */
export const datetimeProvider: WidgetProvider<DatetimeConfig, DatetimeData> = {
  type: 'datetime',

  async fetch(config: DatetimeConfig, ctx: ProviderContext): Promise<DatetimeData> {
    const now = new Date();
    const locale = config.locale ?? 'en-US';
    const format = config.format ?? 'datetime';

    const options: Intl.DateTimeFormatOptions = { timeZone: ctx.timezone };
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

  render(data: DatetimeData, _config: DatetimeConfig): HtmlFragment {
    return `<time datetime="${data.iso}" style="font-size:24px;font-weight:bold">${escapeHtml(data.formatted)}</time>`;
  },
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
