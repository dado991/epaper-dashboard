import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { typographyToCss, type TypographyConfig } from './typography.js';
import { strings } from './i18n.js';
import dayjs from './dayjsSetup.js';

export interface CountdownConfig extends TypographyConfig {
  /** Target date/time in ISO 8601 format (e.g. '2025-12-31T23:59:59'). */
  targetDate: string;
  /** Label displayed above the countdown (e.g. 'New Year'). */
  label?: string;
}

export interface CountdownData {
  label: string;
  targetDate: string;
  /** Total remaining milliseconds. Negative if the target is in the past. */
  remainingMs: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  isPast: boolean;
  /**
   * Language-dependent past-event message, resolved at fetch time from
   * `strings(ctx.language).countdownEventPassed` and rendered verbatim.
   */
  pastMessage: string;
}

/**
 * Computes the countdown breakdown from a given "now" to a target date.
 * Exported for testability (date-math edge cases).
 */
export function computeCountdown(
  now: Date,
  targetDate: Date,
  label: string,
  pastMessage: string,
): CountdownData {
  const remainingMs = targetDate.getTime() - now.getTime();
  const isPast = remainingMs <= 0;
  const absMs = Math.abs(remainingMs);

  const totalSeconds = Math.floor(absMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return {
    label,
    targetDate: targetDate.toISOString(),
    remainingMs,
    days,
    hours,
    minutes,
    seconds,
    isPast,
    pastMessage,
  };
}

/**
 * Countdown widget provider. Computes the remaining time until a configured
 * target date/time without any external network call (Requirement 3.3).
 */
/**
 * Checks whether a date string includes an explicit timezone offset
 * (Z, +HH:MM, or -HH:MM). If it does, we honor it as-is.
 * If not, we interpret the date in the user's configured timezone.
 */
function hasExplicitOffset(dateStr: string): boolean {
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(dateStr);
}

export const countdownProvider: WidgetProvider<CountdownConfig, CountdownData> = {
  type: 'countdown',
  dataPolicy: 'computed',

  async fetch(config: CountdownConfig, ctx: ProviderContext): Promise<CountdownData> {
    const now = new Date();

    // If the targetDate has no explicit offset, interpret it in the user's
    // configured timezone rather than defaulting to UTC (Bug 3 fix).
    let target: Date;
    if (hasExplicitOffset(config.targetDate)) {
      target = new Date(config.targetDate);
    } else {
      target = dayjs.tz(config.targetDate, ctx.timezone).toDate();
    }

    if (isNaN(target.getTime())) {
      throw new Error(`Invalid targetDate: ${config.targetDate}`);
    }

    return computeCountdown(
      now,
      target,
      config.label ?? '',
      strings(ctx.language).countdownEventPassed,
    );
  },

  render(data: CountdownData, config: CountdownConfig): HtmlFragment {
    const css = typographyToCss(config);
    const labelHtml = data.label
      ? `<div style="font-size:14px;margin-bottom:4px">${escapeHtml(data.label)}</div>`
      : '';
    if (data.isPast) {
      // Fall back to the English message for stale cached data predating this field.
      const pastMessage = data.pastMessage ?? strings('en').countdownEventPassed;
      return `<div style="${css}">${labelHtml}<div style="font-size:20px;font-weight:bold">${escapeHtml(pastMessage)}</div></div>`;
    }
    const parts: string[] = [];
    if (data.days > 0) parts.push(`${data.days}d`);
    if (data.hours > 0 || data.days > 0) parts.push(`${data.hours}h`);
    parts.push(`${data.minutes}m`);
    parts.push(`${data.seconds}s`);
    return `<div style="${css}">${labelHtml}<div style="font-size:20px;font-weight:bold">${parts.join(' ')}</div></div>`;
  },
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
