/**
 * World Clocks widget provider (`world_clocks`).
 *
 * Displays the current time for a configured list of IANA time zones as either
 * round analog clock faces (default) or a digital numeric list. The provider is
 * compute-only: `fetch()` performs no network request — it derives each clock's
 * local time, analog hand angles, and (for non-home clocks) an offset and
 * day-relative label against a designated Home_Clock, baking everything into a
 * self-contained data object so `render()` stays pure.
 *
 * This file defines the config/data types and the compute-only `fetch()`; the
 * analog/digital `render()` lands in a subsequent task.
 */

import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { strings } from './i18n.js';
import dayjs from './dayjsSetup.js';

/**
 * Minimal HTML-escape for text interpolated into the render fragment. Mirrors
 * the helper used by the weather/home-assistant providers so all user-derived
 * text (clock labels, formatted times/dates, offset markers) is neutralized
 * before it reaches the rendered document.
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Config shapes
// ---------------------------------------------------------------------------

/** How clocks are rendered: round analog faces or a digital numeric list. */
export type ClockDisplayStyle = 'analog' | 'digital';

/**
 * A single configured clock: a display label and an IANA time-zone identifier.
 * `isHome` designates this entry as the Home_Clock — the offset reference every
 * other clock is compared against. When no entry sets `isHome`, the first
 * configured clock is treated as the Home_Clock.
 */
export interface ClockEntryConfig {
  /** Display label shown beneath/beside the clock. */
  label: string;
  /** IANA time-zone identifier, e.g. `Europe/Rome`. */
  timezone: string;
  /** Designates this entry as the offset reference; first clock if none set. */
  isHome?: boolean;
}

/**
 * Widget configuration stored in `widgets.config` for a `world_clocks` widget.
 * `clocks` is the ordered list of clocks to display; the remaining fields are
 * display toggles with the noted defaults.
 */
export interface WorldClocksConfig {
  /** Ordered list of clocks to display. */
  clocks: ClockEntryConfig[];
  /** Analog faces vs. a digital list; default `analog`. */
  displayStyle?: ClockDisplayStyle;
  /** Show the "Today +3:30" offset/day-relative line; default true. */
  showOffset?: boolean;
  /** Show the localized local date per clock; default false. */
  showDate?: boolean;
  /** Analog: draw a second hand; default false. */
  showSeconds?: boolean;
  /** Digital: AM/PM vs 24h; default derived from locale. */
  hour12?: boolean;
  /** Shared e-paper conversion mode (consumed by the preview pipeline). */
  conversionMode?: string;
  /** Shared e-paper threshold value (consumed by the preview pipeline). */
  thresholdValue?: number;
}

// ---------------------------------------------------------------------------
// Data shapes
// ---------------------------------------------------------------------------

/** A clock's calendar-day relationship to the Home_Clock at the current instant. */
export type DayRelative = 'yesterday' | 'today' | 'tomorrow';

/**
 * A single resolved clock, baked at fetch time so `render()` stays pure. All
 * time math (hand angles, offsets, day-relative) is computed in `fetch()`;
 * `render()` only rotates hands by the baked angles and prints the strings.
 */
export interface ClockEntryData {
  /** Display label. */
  label: string;
  /** False for an invalid IANA zone; such a clock renders as invalid. */
  valid: boolean;
  /** True for the resolved Home_Clock. */
  isHome: boolean;

  /** Formatted current local time in the zone (digital style). */
  time: string;
  /** Formatted local date; present only when `showDate` is enabled. */
  date?: string;

  /** Hour-hand angle in degrees (0–360); render just rotates by this. */
  hourAngle: number;
  /** Minute-hand angle in degrees (0–360). */
  minuteAngle: number;
  /** Second-hand angle in degrees (0–360); present only when `showSeconds`. */
  secondAngle?: number;

  /** Signed offset vs the Home_Clock, e.g. `+3:30` / `-12:30`; absent for the Home_Clock. */
  offsetLabel?: string;
  /** Day-relative to the Home_Clock; absent for the Home_Clock. */
  dayRelative?: DayRelative;
}

/**
 * Self-contained data object returned by `fetch()` and persisted to
 * `widgets.lastDataJson`. Localized day-relative labels are baked in from
 * `ctx.locale`.
 */
export interface WorldClocksData {
  /** Resolved clocks, one per configured entry, in config order. */
  clocks: ClockEntryData[];
  /** Resolved display style. */
  displayStyle: ClockDisplayStyle;
  /** Whether the offset/day-relative line is shown. */
  showOffset: boolean;
  /** Whether the local date line is shown. */
  showDate: boolean;
  /** Whether analog second hands are drawn. */
  showSeconds: boolean;
  /** Label of the resolved Home_Clock (for reference). */
  homeLabel: string;
  /** ISO 8601 timestamp of when the data was computed. */
  generatedAt: string;
  /** Localized day-relative labels baked at fetch time from `ctx.locale`. */
  labels: { yesterday: string; today: string; tomorrow: string };
}

// ---------------------------------------------------------------------------
// Time-math helpers (pure, deterministic given the passed instant)
// ---------------------------------------------------------------------------

/**
 * Maps our locale value to a dayjs locale key. dayjs uses short locale codes
 * (`'it'`, `'en'`) rather than full BCP 47 tags. `en` is dayjs's built-in
 * default; the Italian locale is registered in dayjsSetup.ts. Mirrors the
 * helper used by the `datetime` provider.
 */
function localeToDayjs(locale: ProviderContext['locale'] | undefined): string {
  return locale === 'it' ? 'it' : 'en';
}

/**
 * Validates an IANA time-zone identifier defensively. `Intl.DateTimeFormat`
 * throws a `RangeError` for an unknown zone, so a successful construction is
 * treated as a valid zone.
 */
export function isValidTimeZone(timezone: string): boolean {
  if (!timezone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats a signed minute offset as a `±H:MM` label, e.g. `+3:30`, `-12:30`,
 * `+0:00`. The hour part is not zero-padded (matching the design examples); the
 * minute part always is.
 */
export function formatOffsetLabel(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? '-' : '+';
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return `${sign}${hours}:${String(minutes).padStart(2, '0')}`;
}

/**
 * Compares a zone's calendar date to the Home_Clock's calendar date at the same
 * instant and returns whether the zone is a day behind, on the same day, or a
 * day ahead. Zones can differ by at most one calendar day for any real offset,
 * so the comparison collapses to yesterday / today / tomorrow.
 */
export function computeDayRelative(zoneDate: string, homeDate: string): DayRelative {
  if (zoneDate === homeDate) return 'today';
  return zoneDate < homeDate ? 'yesterday' : 'tomorrow';
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Provider registration for `world_clocks`. `fetch()` is compute-only (no
 * network) and bakes all time math into the returned data; `render()` lands in
 * a subsequent task and still throws until then.
 */
export const worldClocksProvider: WidgetProvider<WorldClocksConfig, WorldClocksData> = {
  type: 'world_clocks',
  dataPolicy: 'computed',

  async fetch(config: WorldClocksConfig, ctx: ProviderContext): Promise<WorldClocksData> {
    // Req 3.12: at least one clock is required.
    if (!config.clocks || config.clocks.length === 0) {
      throw new Error('World Clocks provider: at least one clock is required');
    }

    const displayStyle: ClockDisplayStyle = config.displayStyle ?? 'analog';
    const showOffset = config.showOffset ?? true;
    const showDate = config.showDate ?? false;
    const showSeconds = config.showSeconds ?? false;
    const hour12 = config.hour12 ?? ctx.locale !== 'it';
    const dayjsLocale = localeToDayjs(ctx.locale);

    // Req 4.4 → 3.4: Home_Clock is the first entry flagged `isHome`, else the
    // first configured clock. First wins even if several are flagged.
    const homeIndex = Math.max(
      0,
      config.clocks.findIndex((c) => c.isHome === true),
    );
    const homeClock = config.clocks[homeIndex]!;
    const homeZoneValid = isValidTimeZone(homeClock.timezone);

    // A single instant for the whole widget so every clock is consistent and
    // the result is deterministic given the current time (Req 3.5).
    const now = dayjs();

    const timeFormat = hour12 ? 'h:mm A' : 'HH:mm';
    const timeFormatWithSeconds = hour12 ? 'h:mm:ss A' : 'HH:mm:ss';
    const dateFormat = 'ddd, D MMM YYYY';

    // The home zone's calendar date and UTC offset — the reference for every
    // non-home clock's offset and day-relative computation.
    const homeInstant = homeZoneValid ? now.tz(homeClock.timezone) : now;
    const homeDate = homeInstant.format('YYYY-MM-DD');
    const homeOffsetMinutes = homeZoneValid ? homeInstant.utcOffset() : now.utcOffset();

    const clocks: ClockEntryData[] = config.clocks.map((clock, index) => {
      const isHome = index === homeIndex;

      // Req 3.11: invalid zone renders as invalid rather than failing the widget.
      if (!isValidTimeZone(clock.timezone)) {
        return {
          label: clock.label,
          valid: false,
          isHome,
          time: '',
          hourAngle: 0,
          minuteAngle: 0,
        };
      }

      const local = now.tz(clock.timezone).locale(dayjsLocale);
      const hours = local.hour();
      const minutes = local.minute();
      const seconds = local.second();

      // Analog hand angles in degrees (Req 3.7). Minute hand advances smoothly
      // with seconds; hour hand advances smoothly with minutes.
      const minuteAngle = minutes * 6 + seconds * 0.1;
      const hourAngle = (hours % 12) * 30 + minutes * 0.5;

      const entry: ClockEntryData = {
        label: clock.label,
        valid: true,
        isHome,
        time: local.format(showSeconds ? timeFormatWithSeconds : timeFormat),
        hourAngle,
        minuteAngle,
      };

      if (showSeconds) {
        entry.secondAngle = seconds * 6;
      }

      if (showDate) {
        entry.date = local.format(dateFormat);
      }

      // Req 3.6 / 3.9: non-home clocks carry an offset and day-relative against
      // the Home_Clock; the Home_Clock itself carries neither.
      if (!isHome) {
        const offsetMinutes = local.utcOffset() - homeOffsetMinutes;
        entry.offsetLabel = formatOffsetLabel(offsetMinutes);
        entry.dayRelative = computeDayRelative(local.format('YYYY-MM-DD'), homeDate);
      }

      return entry;
    });

    const s = strings(ctx.language);

    return {
      clocks,
      displayStyle,
      showOffset,
      showDate,
      showSeconds,
      homeLabel: homeClock.label,
      generatedAt: now.toISOString(),
      labels: {
        yesterday: s.worldClocksYesterday,
        today: s.worldClocksToday,
        tomorrow: s.worldClocksTomorrow,
      },
    };
  },

  /**
   * Renders the resolved clocks as either analog SVG faces or a digital list.
   * Pure over `WorldClocksData`: no network, randomness, or wall-clock reads —
   * every value (including all SVG hand angles) comes from the data object
   * baked by `fetch()`. `render()` performs no time math; it only rotates hands
   * by the baked angles and prints the baked strings.
   *
   * - `analog` (default): a wrapping row of clock cells, each an inline SVG face
   *   (circle, hour ticks, hour/minute/[second] hands rotated via
   *   `transform="rotate(...)"`), the label beneath, and — when `showOffset` —
   *   the day-relative + offset line (Req 3.7, 3.9).
   * - `digital`: a stacked list per clock — a big time, optional offset/
   *   day-relative and date lines, and the label (Req 3.8, 3.9, 3.10).
   * - Invalid clocks show a localized invalid-zone marker in both styles
   *   (Req 3.11).
   *
   * Black strokes/fills on a light face so the output converts cleanly to
   * monochrome with no color reliance. All text is HTML-escaped.
   */
  render(data: WorldClocksData, _config: WorldClocksConfig): HtmlFragment {
    const clocks = data.clocks ?? [];
    // The data object carries only day-relative labels; the invalid-zone marker
    // is not baked in, so fall back to a localized default (English table).
    const invalidLabel = strings('en').worldClocksInvalidZone;
    const dayLabels = data.labels ?? { yesterday: 'Yesterday', today: 'Today', tomorrow: 'Tomorrow' };

    const body =
      data.displayStyle === 'digital'
        ? renderDigital(clocks, data, dayLabels, invalidLabel)
        : renderAnalog(clocks, data, dayLabels, invalidLabel);

    return (
      `<div style="display:flex;flex-direction:column;height:100%;padding:8px;` +
      `font-family:sans-serif;box-sizing:border-box;overflow:hidden">` +
      body +
      `</div>`
    );
  },
};

// ---------------------------------------------------------------------------
// Render helpers (pure; consume only the baked data)
// ---------------------------------------------------------------------------

/** Localized day-relative labels baked into the data. */
type DayLabels = WorldClocksData['labels'];

/**
 * Resolves the day-relative label ("Yesterday"/"Today"/"Tomorrow") for a clock
 * from the baked, localized label set.
 */
function dayRelativeLabel(rel: DayRelative | undefined, labels: DayLabels): string {
  switch (rel) {
    case 'yesterday':
      return labels.yesterday;
    case 'tomorrow':
      return labels.tomorrow;
    case 'today':
    default:
      return labels.today;
  }
}

/**
 * Builds the "Today +3:30" style offset line for a non-home clock: the
 * day-relative label followed by the signed offset. Returns '' for the
 * Home_Clock (which carries no offset) or when the offset is absent.
 */
function offsetLine(clock: ClockEntryData, labels: DayLabels): string {
  if (clock.isHome || clock.offsetLabel === undefined) {
    return '';
  }
  const rel = dayRelativeLabel(clock.dayRelative, labels);
  return `${escapeHtml(rel)} ${escapeHtml(clock.offsetLabel)}`;
}

/**
 * Renders the analog style: a wrapping flex row of clock cells. Each valid cell
 * is an inline SVG face with the label beneath and an optional offset line;
 * invalid cells show the invalid-zone marker in place of the face.
 */
function renderAnalog(
  clocks: ClockEntryData[],
  data: WorldClocksData,
  labels: DayLabels,
  invalidLabel: string,
): string {
  const cells = clocks
    .map((clock) => renderAnalogCell(clock, data, labels, invalidLabel))
    .join('');
  return (
    `<div style="display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:center;` +
    `gap:12px;height:100%;overflow:hidden">` +
    cells +
    `</div>`
  );
}

/** Renders a single analog clock cell: the SVG face, label, and offset line. */
function renderAnalogCell(
  clock: ClockEntryData,
  data: WorldClocksData,
  labels: DayLabels,
  invalidLabel: string,
): string {
  const label = `<div style="font-size:13px;font-weight:bold;text-align:center;` +
    `max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">` +
    `${escapeHtml(clock.label)}</div>`;

  if (!clock.valid) {
    return (
      `<div style="display:flex;flex-direction:column;align-items:center;gap:4px">` +
      label +
      `<div style="font-size:11px">${escapeHtml(invalidLabel)}</div>` +
      `</div>`
    );
  }

  const face = renderClockFace(clock, data.showSeconds);

  const offset = data.showOffset ? offsetLine(clock, labels) : '';
  const offsetHtml = offset ? `<div style="font-size:11px">${offset}</div>` : '';

  const dateHtml =
    data.showDate && clock.date
      ? `<div style="font-size:10px">${escapeHtml(clock.date)}</div>`
      : '';

  return (
    `<div style="display:flex;flex-direction:column;align-items:center;gap:2px">` +
    face +
    label +
    offsetHtml +
    dateHtml +
    `</div>`
  );
}

/**
 * Builds an inline-SVG analog clock face from the baked hand angles. Draws the
 * dial circle, 12 hour ticks, and the hour/minute (and optional second) hands
 * rotated via `transform="rotate(angle cx cy)"`. All numeric attributes derive
 * from the computed angles baked in `fetch()` — `render()` adds no time math.
 * Black strokes/fills on a light face for clean monochrome conversion.
 */
function renderClockFace(clock: ClockEntryData, showSeconds: boolean): string {
  const size = 88;
  const c = size / 2;
  const r = c - 4;

  // 12 hour ticks around the dial (positions are geometry, not time math).
  let ticks = '';
  for (let i = 0; i < 12; i += 1) {
    const angle = (i * 30 * Math.PI) / 180;
    const outer = r - 2;
    const inner = r - (i % 3 === 0 ? 9 : 5);
    const sin = Math.sin(angle);
    const cos = Math.cos(angle);
    const x1 = round1(c + sin * inner);
    const y1 = round1(c - cos * inner);
    const x2 = round1(c + sin * outer);
    const y2 = round1(c - cos * outer);
    ticks +=
      `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#000" ` +
      `stroke-width="${i % 3 === 0 ? 2 : 1}"/>`;
  }

  // Hands drawn straight up (12 o'clock) and rotated by the baked angle about
  // the dial center. A degree angle of 0 points up; SVG rotate is clockwise.
  const hourHand =
    `<line x1="${c}" y1="${c}" x2="${c}" y2="${round1(c - r * 0.5)}" stroke="#000" ` +
    `stroke-width="3.5" stroke-linecap="round" ` +
    `transform="rotate(${round1(clock.hourAngle)} ${c} ${c})"/>`;
  const minuteHand =
    `<line x1="${c}" y1="${c}" x2="${c}" y2="${round1(c - r * 0.78)}" stroke="#000" ` +
    `stroke-width="2.5" stroke-linecap="round" ` +
    `transform="rotate(${round1(clock.minuteAngle)} ${c} ${c})"/>`;
  const secondHand =
    showSeconds && clock.secondAngle !== undefined
      ? `<line x1="${c}" y1="${round1(c + r * 0.18)}" x2="${c}" y2="${round1(c - r * 0.85)}" ` +
        `stroke="#000" stroke-width="1" stroke-linecap="round" ` +
        `transform="rotate(${round1(clock.secondAngle)} ${c} ${c})"/>`
      : '';

  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" style="flex:none" ` +
    `role="img" aria-label="${escapeHtml(clock.label)} ${escapeHtml(clock.time)}">` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="#fff" stroke="#000" stroke-width="2"/>` +
    ticks +
    hourHand +
    minuteHand +
    secondHand +
    `<circle cx="${c}" cy="${c}" r="2.5" fill="#000"/>` +
    `</svg>`
  );
}

/**
 * Renders the digital style: a stacked list of clocks. Each valid row shows a
 * big time, an optional offset/day-relative line and date line, and the label;
 * invalid rows show the label with the invalid-zone marker.
 */
function renderDigital(
  clocks: ClockEntryData[],
  data: WorldClocksData,
  labels: DayLabels,
  invalidLabel: string,
): string {
  const rows = clocks
    .map((clock) => renderDigitalRow(clock, data, labels, invalidLabel))
    .join('');
  return (
    `<div style="display:flex;flex-direction:column;gap:8px;height:100%;overflow:hidden">` +
    rows +
    `</div>`
  );
}

/** Renders a single digital clock row. */
function renderDigitalRow(
  clock: ClockEntryData,
  data: WorldClocksData,
  labels: DayLabels,
  invalidLabel: string,
): string {
  const label =
    `<div style="font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">` +
    `${escapeHtml(clock.label)}</div>`;

  if (!clock.valid) {
    return (
      `<div style="display:flex;flex-direction:column">` +
      label +
      `<div style="font-size:12px">${escapeHtml(invalidLabel)}</div>` +
      `</div>`
    );
  }

  const time = `<div style="font-size:26px;font-weight:bold;line-height:1.1">${escapeHtml(clock.time)}</div>`;

  const offset = data.showOffset ? offsetLine(clock, labels) : '';
  const offsetHtml = offset ? `<div style="font-size:12px">${offset}</div>` : '';

  const dateHtml =
    data.showDate && clock.date
      ? `<div style="font-size:11px">${escapeHtml(clock.date)}</div>`
      : '';

  return (
    `<div style="display:flex;flex-direction:column">` +
    label +
    time +
    offsetHtml +
    dateHtml +
    `</div>`
  );
}

/** Rounds to one decimal place to keep SVG numeric attributes compact. */
function round1(n: number): number {
  return Math.round(n * 10) / 10;
}
