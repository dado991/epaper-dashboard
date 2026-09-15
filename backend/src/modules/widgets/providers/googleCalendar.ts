import ical from 'node-ical';
import type { VEvent, DateWithTimeZone, ParameterValue } from 'node-ical';
import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { formatDateTime } from './localeFormat.js';
import { strings } from './i18n.js';
import { typographyToCss, type TypographyConfig } from './typography.js';

/** Clock convention for the baked event time labels. */
export type CalendarTimeFormat = '24h' | '12h';

/** How the date-group header is formatted. */
export type CalendarDateHeaderFormat = 'weekday-short' | 'weekday-long' | 'numeric';

/** How the time label is placed relative to the event summary. */
export type CalendarTimePosition = 'before' | 'above' | 'hidden';

/** Vertical density preset controlling padding and spacing. */
export type CalendarDensity = 'comfortable' | 'compact';

export interface GoogleCalendarConfig {
  /** Private iCal (.ics) URL from Google Calendar. */
  icsUrl: string;
  /** Maximum number of events to return. Default: 10. */
  maxEvents?: number;
  /** How many days ahead to look for events. Default: 7. */
  daysAhead?: number;

  // --- Arrangement / content ---
  /** Group events under a date header. Default: true. */
  groupByDate?: boolean;
  /** Show the event time / all-day label. Default: true. */
  showTime?: boolean;
  /** Show the event location when present. Default: true. */
  showLocation?: boolean;
  /** Clock convention for timed events. Default: '24h'. */
  timeFormat?: CalendarTimeFormat;
  /** Placement of the time label relative to the summary. Default: 'before'. */
  timePosition?: CalendarTimePosition;
  /** Vertical density preset. Default: 'comfortable'. */
  layoutDensity?: CalendarDensity;

  // --- Appearance ---
  /** Draw a divider line under each date header. Default: true. */
  headerDivider?: boolean;
  /** Divider color (hex). Default: '#cccccc'. */
  headerDividerColor?: string;
  /** Date-group header format. Default: 'weekday-short'. */
  dateHeaderFormat?: CalendarDateHeaderFormat;

  // --- Typography (per text region; unset = legacy default appearance) ---
  /** Date-group header typography. */
  headerTypography?: TypographyConfig;
  /** Event summary/title typography. */
  eventTypography?: TypographyConfig;
  /** Event time label typography. */
  timeTypography?: TypographyConfig;
  /** Event location typography. */
  locationTypography?: TypographyConfig;
}

/**
 * Fetch-time formatting options that influence the baked, locale-aware
 * `dateHeader` / `timeLabel` strings. Kept separate from the render-only
 * styling config because these values must be applied when the strings are
 * produced in {@link extractEvents}. Optional so existing positional callers
 * (and cached data) keep the previous behavior.
 */
export interface CalendarFormatOptions {
  timeFormat?: CalendarTimeFormat;
  dateHeaderFormat?: CalendarDateHeaderFormat;
}

export interface CalendarEvent {
  summary: string;
  start: string; // ISO 8601 (kept for sorting/fallback)
  end: string; // ISO 8601
  isAllDay: boolean;
  location?: string;
  /** Pre-formatted, locale-aware date-group header, baked at fetch time. */
  dateHeader: string;
  /** Pre-formatted, locale-aware time range (or all-day label), baked at fetch time. */
  timeLabel: string;
}

export interface GoogleCalendarData {
  events: CalendarEvent[];
  generatedAt: string;
  /** IANA timezone for display formatting (e.g. 'Europe/Rome'). Set from ProviderContext during fetch. */
  timezone?: string;
  /** Language-dependent labels, baked at fetch time. */
  labels: { allDay: string; noEvents: string };
}

/**
 * Resolved presentation settings for the calendar renderer, with all defaults
 * applied. Consumers of {@link resolveDisplay} get concrete values so `render`
 * stays free of default-coalescing noise. When a config is absent (stale cache)
 * this yields the legacy appearance.
 */
interface ResolvedCalendarDisplay {
  groupByDate: boolean;
  showTime: boolean;
  showLocation: boolean;
  timePosition: CalendarTimePosition;
  headerDivider: boolean;
  headerDividerColor: string;
  /** Container padding in px, derived from the density preset. */
  containerPadding: number;
  /** Gap between events in px, derived from the density preset. */
  eventGap: number;
  headerTypography?: TypographyConfig;
  eventTypography?: TypographyConfig;
  timeTypography?: TypographyConfig;
  locationTypography?: TypographyConfig;
}

/**
 * Resolves a (possibly partial or undefined) config into concrete display
 * settings, applying defaults that preserve the widget's historical look when
 * fields are unset.
 */
function resolveDisplay(config: GoogleCalendarConfig | undefined): ResolvedCalendarDisplay {
  const compact = config?.layoutDensity === 'compact';
  return {
    groupByDate: config?.groupByDate ?? true,
    showTime: config?.showTime ?? true,
    showLocation: config?.showLocation ?? true,
    timePosition: config?.timePosition ?? 'before',
    headerDivider: config?.headerDivider ?? true,
    headerDividerColor: config?.headerDividerColor ?? '#cccccc',
    containerPadding: compact ? 2 : 4,
    eventGap: compact ? 2 : 4,
    ...(config?.headerTypography ? { headerTypography: config.headerTypography } : {}),
    ...(config?.eventTypography ? { eventTypography: config.eventTypography } : {}),
    ...(config?.timeTypography ? { timeTypography: config.timeTypography } : {}),
    ...(config?.locationTypography ? { locationTypography: config.locationTypography } : {}),
  };
}

/**
 * Extracts the plain string value from a node-ical ParameterValue.
 * Properties with params are returned as `{ val, params }` objects.
 */
function paramValue(val: ParameterValue | undefined): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  return (val as { val: string }).val ?? '';
}

/**
 * Formats a Date in a given IANA timezone as an ISO-like string for display purposes.
 */
function formatInTimezone(date: Date, timezone: string): string {
  return date.toLocaleString('sv-SE', { timeZone: timezone }).replace(' ', 'T') + getOffsetSuffix(date, timezone);
}

function getOffsetSuffix(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    timeZoneName: 'shortOffset',
  }).formatToParts(date);
  const tzPart = parts.find((p) => p.type === 'timeZoneName');
  if (!tzPart) return 'Z';
  // e.g. "GMT+2" or "GMT-5:30" or "GMT"
  const match = tzPart.value.match(/GMT([+-]\d{1,2}(?::\d{2})?)?/);
  if (!match || !match[1]) return '+00:00';
  const raw = match[1];
  // Normalize "+2" to "+02:00"
  if (!raw.includes(':')) {
    const sign = raw[0]!;
    const hrs = raw.slice(1).padStart(2, '0');
    return `${sign}${hrs}:00`;
  }
  const sign = raw[0]!;
  const [hrs, mins] = raw.slice(1).split(':');
  return `${sign}${hrs!.padStart(2, '0')}:${mins!.padStart(2, '0')}`;
}

/**
 * Core event extraction logic, exported for testability.
 * Parses an ICS string and returns sorted upcoming events.
 */
export function extractEvents(
  icsData: string,
  timezone: string,
  maxEvents: number,
  daysAhead: number,
  ctx: Pick<ProviderContext, 'language' | 'locale'>,
  now?: Date,
  formatOptions?: CalendarFormatOptions,
): CalendarEvent[] {
  const currentTime = now ?? new Date();
  const endWindow = new Date(currentTime.getTime() + daysAhead * 24 * 60 * 60 * 1000);

  const parsed = ical.sync.parseICS(icsData);
  const events: CalendarEvent[] = [];
  const allDayLabel = strings(ctx.language).calendarAllDay;
  const tzOption = timezone ? { timeZone: timezone } : {};

  const dateHeaderFormat = formatOptions?.dateHeaderFormat ?? 'weekday-short';
  const use12h = formatOptions?.timeFormat === '12h';

  // Map the header preset to Intl options. 'weekday-short' is the historical
  // default (e.g. "Mon, Jan 6"); the others opt into a long weekday or a purely
  // numeric date.
  const headerDateOptions: Intl.DateTimeFormatOptions =
    dateHeaderFormat === 'weekday-long'
      ? { weekday: 'long', month: 'short', day: 'numeric' }
      : dateHeaderFormat === 'numeric'
        ? { year: 'numeric', month: 'numeric', day: 'numeric' }
        : { weekday: 'short', month: 'short', day: 'numeric' };

  const buildDateHeader = (start: string): string =>
    formatDateTime(new Date(start), ctx.locale, {
      ...headerDateOptions,
      ...tzOption,
    });

  const buildTimeLabel = (start: string, end: string, isAllDay: boolean): string => {
    if (isAllDay) return allDayLabel;
    const timeOptions: Intl.DateTimeFormatOptions = {
      hour: '2-digit',
      minute: '2-digit',
      hour12: use12h,
      ...tzOption,
    };
    const startTime = formatDateTime(new Date(start), ctx.locale, timeOptions);
    const endTime = formatDateTime(new Date(end), ctx.locale, timeOptions);
    return `${startTime} - ${endTime}`;
  };

  for (const key of Object.keys(parsed)) {
    const component = parsed[key];
    if (!component || component.type !== 'VEVENT') continue;

    const vevent = component as VEvent;

    if (vevent.rrule) {
      // Recurring event: expand instances within the window
      const instances = ical.expandRecurringEvent(vevent, {
        from: currentTime,
        to: endWindow,
      });

      for (const instance of instances) {
        const isAllDay = instance.isFullDay;
        const start = instance.start.toISOString();
        const end = instance.end.toISOString();
        events.push({
          summary: paramValue(instance.summary),
          start,
          end,
          isAllDay,
          ...(paramValue(vevent.location) ? { location: paramValue(vevent.location) } : {}),
          dateHeader: buildDateHeader(start),
          timeLabel: buildTimeLabel(start, end, isAllDay),
        });
      }
    } else {
      // Non-recurring event: check if it falls within the window
      const start = vevent.start as DateWithTimeZone;
      const end = (vevent.end ?? start) as DateWithTimeZone;

      if (!start) continue;

      // Event is upcoming if it hasn't ended yet and starts before the window end
      if (end < currentTime || start > endWindow) continue;

      const isAllDay = vevent.datetype === 'date';
      const startIso = start.toISOString();
      const endIso = end.toISOString();

      events.push({
        summary: paramValue(vevent.summary),
        start: startIso,
        end: endIso,
        isAllDay,
        ...(paramValue(vevent.location) ? { location: paramValue(vevent.location) } : {}),
        dateHeader: buildDateHeader(startIso),
        timeLabel: buildTimeLabel(startIso, endIso, isAllDay),
      });
    }
  }

  // Sort by start time, all-day events first within the same day
  events.sort((a, b) => {
    const aStart = new Date(a.start).getTime();
    const bStart = new Date(b.start).getTime();
    if (aStart !== bStart) return aStart - bStart;
    // All-day events first
    if (a.isAllDay && !b.isAllDay) return -1;
    if (!a.isAllDay && b.isAllDay) return 1;
    return 0;
  });

  return events.slice(0, maxEvents);
}

/**
 * Google Calendar widget provider. Fetches and parses a private .ics URL,
 * extracts upcoming events respecting the configured timezone, and normalizes
 * them into a stable data shape for rendering (Requirement 3.4).
 */
export const googleCalendarProvider: WidgetProvider<GoogleCalendarConfig, GoogleCalendarData> = {
  type: 'google_calendar',

  async fetch(config: GoogleCalendarConfig, ctx: ProviderContext): Promise<GoogleCalendarData> {
    const { icsUrl, maxEvents = 10, daysAhead = 7 } = config;

    if (!icsUrl) {
      throw new Error('google_calendar provider requires an icsUrl config value');
    }

    // Fetch the ICS data from the private URL
    const response = await globalThis.fetch(icsUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch ICS URL: HTTP ${response.status}`);
    }
    const icsData = await response.text();

    // The date/time labels are baked here, so the time-format and header-format
    // choices must be applied at fetch time (not in render).
    const formatOptions: CalendarFormatOptions = {
      ...(config.timeFormat ? { timeFormat: config.timeFormat } : {}),
      ...(config.dateHeaderFormat ? { dateHeaderFormat: config.dateHeaderFormat } : {}),
    };
    const events = extractEvents(icsData, ctx.timezone, maxEvents, daysAhead, ctx, undefined, formatOptions);
    const s = strings(ctx.language);

    return {
      events,
      generatedAt: new Date().toISOString(),
      timezone: ctx.timezone,
      labels: { allDay: s.calendarAllDay, noEvents: s.calendarNoEvents },
    };
  },

  render(data: GoogleCalendarData, config: GoogleCalendarConfig): HtmlFragment {
    const display = resolveDisplay(config);

    if (data.events.length === 0) {
      // Fall back to English literal for stale cached data lacking labels.
      const noEvents = data.labels?.noEvents ?? 'No upcoming events';
      return `<div style="padding:8px;font-size:14px;color:#666">${escapeHtml(noEvents)}</div>`;
    }

    const tzOption = data.timezone ? { timeZone: data.timezone } : {};

    // Per-region styles: when the region's typography is unset, emit the legacy
    // inline style so existing widgets keep their exact appearance; when set,
    // derive the style from the shared typography helper.
    const headerStyle = display.headerTypography
      ? typographyToCss(display.headerTypography)
      : 'font-size:12px;font-weight:bold;color:#000';
    const timeStyle = display.timeTypography
      ? typographyToCss(display.timeTypography)
      : 'font-size:11px;color:#555';
    const eventStyle = display.eventTypography
      ? typographyToCss(display.eventTypography)
      : 'font-size:13px';
    const locationStyle = display.locationTypography
      ? typographyToCss(display.locationTypography)
      : 'font-size:10px;color:#888';

    let html = `<div style="font-family:sans-serif;padding:${display.containerPadding}px">`;

    let currentDate = '';
    for (const event of data.events) {
      // Consume the baked, locale-aware header; fall back to English 'en-US'
      // formatting for stale cached rows written before this field existed.
      const dateStr =
        event.dateHeader ??
        new Date(event.start).toLocaleDateString('en-US', {
          weekday: 'short',
          month: 'short',
          day: 'numeric',
          ...tzOption,
        });

      // Group by date (optional). Keeps the legacy 8px top margin on every
      // header so the default appearance is unchanged.
      if (display.groupByDate && dateStr !== currentDate) {
        currentDate = dateStr;
        const dividerCss = display.headerDivider
          ? `border-bottom:1px solid ${display.headerDividerColor};padding-bottom:2px;`
          : '';
        html += `<div style="${headerStyle};margin-top:8px;margin-bottom:4px;${dividerCss}">${escapeHtml(dateStr)}</div>`;
      }

      // Consume the baked, locale-aware time label; fall back to English
      // 'en-US' formatting and the English 'All day' literal for stale rows.
      let timeStr: string;
      if (event.timeLabel !== undefined) {
        timeStr = event.timeLabel;
      } else if (event.isAllDay) {
        timeStr = 'All day';
      } else {
        const startTime = new Date(event.start).toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
          ...tzOption,
        });
        const endTime = new Date(event.end).toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
          ...tzOption,
        });
        timeStr = `${startTime} - ${endTime}`;
      }

      const showTime = display.showTime && display.timePosition !== 'hidden';
      const timeHtml = showTime
        ? `<span style="${timeStyle}">${escapeHtml(timeStr)}</span>`
        : '';
      const summaryHtml = `<span style="${eventStyle}">${escapeHtml(event.summary)}</span>`;
      const locationHtml =
        display.showLocation && event.location
          ? ` <span style="${locationStyle}">(${escapeHtml(event.location)})</span>`
          : '';

      html += `<div style="margin-bottom:${display.eventGap}px;padding-left:4px">`;
      if (showTime && display.timePosition === 'above') {
        // Time on its own line above the summary.
        html += `<div>${timeHtml}</div>`;
        html += `<div>${summaryHtml}${locationHtml}</div>`;
      } else {
        // Inline: time (if shown) then summary, matching the legacy layout.
        html += `${timeHtml}${showTime ? ' ' : ''}${summaryHtml}${locationHtml}`;
      }
      html += '</div>';
    }

    html += '</div>';
    return html;
  },
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
