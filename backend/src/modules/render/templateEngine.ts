/**
 * Server-side HTML/CSS template engine for dashboards.
 *
 * Given a dashboard's layout template, resolution, and widget slot assignments
 * (each with its lastDataJson), this module produces a complete HTML document
 * sized to the dashboard's resolution using CSS grid. The render container
 * navigates to this page and takes a screenshot.
 *
 * All fonts/icons are referenced via local paths (bundled in the backend
 * container image) — never remote URLs (Requirement 5.1, 10.3).
 */

import {
  LAYOUT_TEMPLATES,
  type LayoutTemplateKey,
  type SlotGeometry,
} from '../dashboards/layoutTemplates.js';

/**
 * Version tag for the HTML/CSS output of this template engine.
 *
 * It is folded into the Render_Fingerprint (see `fingerprint.ts`) so that a
 * deployment which changes the rendered output — even with identical dashboard
 * data — produces a different fingerprint and invalidates every cached render
 * (Req 6.2). Bump this whenever the generated HTML/CSS changes in a way that
 * alters the screenshot (new markup, layout CSS, font handling, etc.).
 */
export const RENDER_VERSION = '2';
import { isAxisValid, isEqualShareAxis } from '../layouts/dividers.js';
import { getProvider, resolveProviderDataPolicy } from '../widgets/providers/index.js';
import { strings } from '../widgets/providers/i18n.js';
import { FONT_FAMILIES } from '../widgets/providers/typography.js';

/**
 * Mapping from font family name to its filename prefix (without weight suffix or extension).
 * "System Default" is excluded — it uses the OS font stack and needs no @font-face.
 */
const FONT_FILE_MAP: Record<string, string> = {
  Inter: 'Inter',
  'Roboto Slab': 'RobotoSlab',
  Bitter: 'Bitter',
  'IBM Plex Sans': 'IBMPlexSans',
  'IBM Plex Mono': 'IBMPlexMono',
  Literata: 'Literata',
  Archivo: 'Archivo',
  'Space Grotesk': 'SpaceGrotesk',
  'Public Sans': 'PublicSans',
  'JetBrains Mono': 'JetBrainsMono',
  Lora: 'Lora',
  VT323: 'VT323',
  'Bebas Neue': 'BebasNeue',
};

/**
 * Families that ship only a single (regular / 400) weight — no dedicated bold
 * file exists. For these we emit just the 400 @font-face; the browser will
 * synthesize a faux-bold if the user selects bold weight.
 */
const SINGLE_WEIGHT_FONTS = new Set<string>(['VT323', 'Bebas Neue']);

/**
 * Generates @font-face CSS declarations for all fonts in FONT_FAMILIES
 * (excluding "System Default"), with both regular (400) and bold (700) weights.
 */
function generateFontFaceDeclarations(baseUrl: string): string {
  const declarations: string[] = [];

  for (const family of FONT_FAMILIES) {
    if (family === 'System Default') continue;
    const filePrefix = FONT_FILE_MAP[family];
    if (!filePrefix) continue;

    declarations.push(`@font-face {
  font-family: '${family}';
  font-style: normal;
  font-weight: 400;
  src: url('${baseUrl}/fonts/${filePrefix}-Regular.woff2') format('woff2');
}`);

    // Single-weight fonts have no bold file; skip the 700 declaration so the
    // rendered HTML never references a missing woff2.
    if (!SINGLE_WEIGHT_FONTS.has(family)) {
      declarations.push(`@font-face {
  font-family: '${family}';
  font-style: normal;
  font-weight: 700;
  src: url('${baseUrl}/fonts/${filePrefix}-Bold.woff2') format('woff2');
}`);
    }
  }

  return declarations.join('\n');
}

export interface SlotData {
  slotIndex: number;
  widgetType: string;
  config: unknown;
  data: unknown;
}

export interface RenderDashboardInput {
  dashboardId: number;
  /** The layout's base preset key — carries the grid geometry (columns/rows/slots). */
  layoutTemplate: LayoutTemplateKey;
  resolutionWidth: number;
  resolutionHeight: number;
  slots: SlotData[];
  /**
   * Per-column track sizing from the layout's `Divider_Percentages`. When
   * absent or invalid for the base preset, the engine falls back to equal
   * tracks (`repeat(N, 1fr)`) — Req 11.3/11.4.
   */
  columnSizes?: number[];
  /** Per-row track sizing from the layout's `Divider_Percentages`. */
  rowSizes?: number[];
  boxBorderStyle?: string;
  boxBorderWidth?: number;
  boxBorderColor?: string;
  boxBackground?: string;
  /** BCP-47 language tag emitted as the root `<html lang>` attribute. Defaults to 'en'. */
  language?: string;
  /**
   * Output target for the rendered document (Req 10.1):
   *   - `'device'`  — the image a real device fetches. Empty slots render with
   *     NO background, so the editor placeholder is never dithered into
   *     full-screen noise on the panel.
   *   - `'preview'` — a dashboard preview in the GUI. Empty slots get the
   *     `#f5f5f5` placeholder background so the editor shows where unassigned
   *     slots are.
   * Defaults to `'device'`: the device-serving path is the one that must never
   * emit the placeholder, so the safe default is the hygienic one.
   */
  mode?: 'device' | 'preview';
}

/**
 * Identifies which grid axis an invalid-fallback diagnostic refers to.
 */
export type AxisName = 'columns' | 'rows';

/**
 * Optional callback invoked when an axis's percentages are present but invalid
 * for the base preset (count mismatch, non-positive track, or sum ≠ 100). The
 * engine itself stays pure (no logger dependency); the render route passes this
 * callback to record a warning identifying the invalid `Divider_Percentages`
 * (Req 11.4). It is NOT called for a simply-absent axis (the expected default).
 */
export type OnInvalidAxis = (axis: AxisName, sizes: number[], trackCount: number) => void;

/**
 * Computes the CSS `grid-template-{columns,rows}` value for one axis.
 *
 * Resolution order (Req 11.1/11.2/11.3/11.4/13.3):
 *   1. Missing or invalid percentages → `repeat(N, 1fr)` — byte-identical to
 *      the pre-migration legacy output. The invalid case (percentages present
 *      but not valid for the preset) is reported via `onInvalid` for logging.
 *   2. Equal-share percentages → `repeat(N, 1fr)` — again byte-identical, so an
 *      unmodified (migrated) dashboard emits exactly the legacy string.
 *   3. Otherwise → explicit `p₁fr p₂fr … pNfr`, preserving input order.
 */
function axisTemplate(
  sizes: number[] | undefined,
  trackCount: number,
  axis: AxisName,
  onInvalid?: OnInvalidAxis,
): string {
  if (!sizes) {
    return `repeat(${trackCount}, 1fr)`;
  }
  if (!isAxisValid(sizes, trackCount)) {
    onInvalid?.(axis, sizes, trackCount);
    return `repeat(${trackCount}, 1fr)`;
  }
  if (isEqualShareAxis(sizes)) {
    return `repeat(${trackCount}, 1fr)`;
  }
  return sizes.map((p) => `${p}fr`).join(' ');
}

/**
 * Renders a full HTML page for a dashboard. The page is a CSS grid sized
 * exactly to the dashboard's resolution, with each widget slot positioned
 * according to the layout template's grid geometry.
 *
 * The `input.mode` field controls empty-slot hygiene (Req 10.1): in `'preview'`
 * mode empty slots get the `#f5f5f5` editor placeholder background; in
 * `'device'` mode (the default) no empty-slot background is emitted, so an
 * unassigned slot stays white instead of being dithered into noise on the panel.
 *
 * @param input - Dashboard rendering input including layout, resolution, and slot data.
 * @param baseUrl - Base URL for local static assets (fonts, icons). Defaults to '/static'.
 * @param onInvalidAxis - Optional callback invoked when an axis's percentages
 *   are present but invalid for the base preset, so the render route can log a
 *   warning identifying the offending `Divider_Percentages` (Req 11.4). The
 *   engine still falls back to equal tracks regardless.
 * @returns Complete HTML document string.
 */
export function renderDashboardHtml(
  input: RenderDashboardInput,
  baseUrl = '/static',
  onInvalidAxis?: OnInvalidAxis,
): string {
  const template = LAYOUT_TEMPLATES[input.layoutTemplate];
  if (!template) {
    throw new Error(`Unknown layout template: ${input.layoutTemplate}`);
  }

  const slotFragments = buildSlotFragments(template.slots, input.slots, input.language);

  const columnsTemplate = axisTemplate(
    input.columnSizes,
    template.columns,
    'columns',
    onInvalidAxis,
  );
  const rowsTemplate = axisTemplate(input.rowSizes, template.rows, 'rows', onInvalidAxis);

  // Box style CSS
  const borderStyle = input.boxBorderStyle ?? 'none';
  const borderWidth = input.boxBorderWidth ?? 1;
  const borderColor = input.boxBorderColor ?? '#000000';
  const background = input.boxBackground ?? 'transparent';

  const hasBorder = borderStyle !== 'none';
  const slotBorderCss = hasBorder ? `border: ${borderWidth}px ${borderStyle} ${borderColor};` : '';
  const slotBackgroundCss = background !== 'transparent' ? `background: ${background};` : '';
  // Add gap when borders are visible so slots don't merge their borders
  const gridGap = hasBorder ? `gap: ${borderWidth}px;` : 'gap: 0;';

  const lang = escapeHtmlAttr(input.language ?? 'en');

  // Empty-slot placeholder background (Req 10.1): only in preview mode. On
  // device renders we emit no rule at all, so an unassigned slot stays the
  // page background (white) instead of the #f5f5f5 placeholder that would
  // otherwise be dithered into full-screen noise on the panel.
  const mode = input.mode ?? 'device';
  const emptySlotCss = mode === 'preview' ? `.slot-empty {\n  background: #f5f5f5;\n}` : '';

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=${input.resolutionWidth}, initial-scale=1" />
<title>Dashboard ${input.dashboardId}</title>
<style>
${generateFontFaceDeclarations(baseUrl)}
@font-face {
  font-family: 'Material Symbols';
  font-style: normal;
  font-weight: 400;
  src: url('${baseUrl}/icons/MaterialSymbolsOutlined.woff2') format('woff2');
}
*, *::before, *::after {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}
html, body {
  width: ${input.resolutionWidth}px;
  height: ${input.resolutionHeight}px;
  overflow: hidden;
  font-family: 'Inter', 'Noto Color Emoji', sans-serif;
  font-size: 16px;
  line-height: 1.4;
  color: #000;
  background: #fff;
}
.dashboard-grid {
  display: grid;
  width: 100%;
  height: 100%;
  grid-template-columns: ${columnsTemplate};
  grid-template-rows: ${rowsTemplate};
  ${gridGap}
}
.slot {
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
  ${slotBorderCss}
  ${slotBackgroundCss}
}
${emptySlotCss}
.material-symbols {
  font-family: 'Material Symbols';
  font-weight: normal;
  font-style: normal;
  font-size: 24px;
  line-height: 1;
  letter-spacing: normal;
  text-transform: none;
  display: inline-block;
  white-space: nowrap;
  word-wrap: normal;
  direction: ltr;
}
</style>
</head>
<body>
<div class="dashboard-grid">
${slotFragments}
</div>
</body>
</html>`;
}

export interface PreviewResolution {
  width: number;
  height: number;
}

/**
 * Renders a single widget into an HTML page at a specified resolution
 * for preview purposes. Uses the same font-face declarations and CSS reset
 * as the dashboard renderer, but renders a single centered widget instead
 * of a CSS grid.
 *
 * @param widgetType - The widget provider type key (e.g. 'static_text', 'datetime').
 * @param config - Widget configuration object passed to the provider.
 * @param data - Widget data object passed to the provider.
 * @param resolution - Canvas dimensions for the preview (e.g. { width: 400, height: 300 }).
 * @param baseUrl - Base URL for local static assets (fonts, icons). Defaults to '/static'.
 * @returns Complete HTML document string.
 */
export function renderWidgetPreviewHtml(
  widgetType: string,
  config: unknown,
  data: unknown,
  resolution: PreviewResolution,
  baseUrl = '/static',
  language?: string,
): string {
  const provider = getProvider(widgetType);
  let content: string;

  if (provider) {
    try {
      content = provider.render(data, config);
    } catch {
      content = `<div class="slot-error">Render error</div>`;
    }
  } else {
    content = `<div class="slot-error">Unknown widget type: ${escapeHtml(widgetType)}</div>`;
  }

  const lang = escapeHtmlAttr(language ?? 'en');

  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=${resolution.width}, initial-scale=1" />
<title>Widget Preview</title>
<style>
${generateFontFaceDeclarations(baseUrl)}
@font-face {
  font-family: 'Material Symbols';
  font-style: normal;
  font-weight: 400;
  src: url('${baseUrl}/icons/MaterialSymbolsOutlined.woff2') format('woff2');
}
*, *::before, *::after {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}
html, body {
  width: ${resolution.width}px;
  height: ${resolution.height}px;
  overflow: hidden;
  font-family: 'Inter', 'Noto Color Emoji', sans-serif;
  font-size: 16px;
  line-height: 1.4;
  color: #000;
  background: #fff;
}
.preview-container {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
  overflow: hidden;
}
.material-symbols {
  font-family: 'Material Symbols';
  font-weight: normal;
  font-style: normal;
  font-size: 24px;
  line-height: 1;
  letter-spacing: normal;
  text-transform: none;
  display: inline-block;
  white-space: nowrap;
  word-wrap: normal;
  direction: ltr;
}
</style>
</head>
<body>
<div class="preview-container">
${content}
</div>
</body>
</html>`;
}

/**
 * True when a remote widget has no stored data at all (it was never fetched).
 * Dashboard previews and thumbnails render from stored data and never fetch, so
 * such a slot cannot be drawn; a device render fetches the data first.
 */
function hasNoRemoteData(widgetType: string, config: unknown, data: unknown): boolean {
  return (
    (data === null || data === undefined) &&
    resolveProviderDataPolicy(widgetType, config) === 'remote'
  );
}

/**
 * Placeholder for a slot whose remote widget has no data yet. Explains why,
 * instead of the generic "Render error" a provider would produce for no data.
 */
function noDataSlotHtml(language: string | undefined): string {
  const text = strings(language === 'it' ? 'it' : 'en').widgetNoData;
  return `<div class="slot-error slot-no-data">${escapeHtml(text)}</div>`;
}

/**
 * Builds HTML fragments for each slot in the grid, ordered by slot index.
 */
function buildSlotFragments(
  slotGeometries: SlotGeometry[],
  slots: SlotData[],
  language?: string,
): string {
  const slotMap = new Map<number, SlotData>();
  for (const s of slots) {
    slotMap.set(s.slotIndex, s);
  }

  const fragments: string[] = [];

  for (let i = 0; i < slotGeometries.length; i++) {
    const geo = slotGeometries[i]!;
    const gridStyle = `grid-column: ${geo.colStart} / ${geo.colEnd}; grid-row: ${geo.rowStart} / ${geo.rowEnd};`;
    const slotData = slotMap.get(i);

    if (!slotData) {
      fragments.push(`  <div class="slot slot-empty" style="${gridStyle}" data-slot="${i}"></div>`);
      continue;
    }

    const provider = getProvider(slotData.widgetType);
    let content: string;

    if (provider && hasNoRemoteData(slotData.widgetType, slotData.config, slotData.data)) {
      content = noDataSlotHtml(language);
    } else if (provider) {
      try {
        content = provider.render(slotData.data, slotData.config);
      } catch {
        content = `<div class="slot-error">Render error</div>`;
      }
    } else {
      content = `<div class="slot-error">Unknown widget type: ${escapeHtml(slotData.widgetType)}</div>`;
    }

    fragments.push(`  <div class="slot" style="${gridStyle}" data-slot="${i}">${content}</div>`);
  }

  return fragments.join('\n');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Escapes a string for safe use inside a double-quoted HTML attribute value.
 * Reuses the same entity escaping as {@link escapeHtml}, which already handles
 * the quote character.
 */
function escapeHtmlAttr(str: string): string {
  return escapeHtml(str);
}
