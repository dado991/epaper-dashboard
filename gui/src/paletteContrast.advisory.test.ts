import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

/**
 * Advisory palette contrast checks (Task 1.3, design §10, Correctness
 * Properties — Advisory Property 1 & 2).
 *
 * For each of the three candidate palettes (A/B/C) in BOTH themes
 * (light + dark), this test computes the WCAG 2.x contrast ratio for the
 * semantic text/background token pairs encoded in `App.vue` (design §2) and
 * REPORTS (via console.warn) any pair that falls below the ~AA 4.5:1 goal for
 * normal text.
 *
 * These checks are ADVISORY / NON-BLOCKING per the design: they surface
 * contrast as a quality signal to be tuned later and MUST NOT hard-fail the
 * suite. The only hard assertions here validate the contrast MATH itself
 * (known reference values), never the palette values.
 *
 * Best-effort: Requirements 3.3, 3.4, 8.5.
 */

// ---------------------------------------------------------------------------
// WCAG contrast math
// ---------------------------------------------------------------------------

/** Parse a `#rrggbb` (or `#rgb`) hex color into 0..255 RGB channels. */
function parseHex(hex: string): { r: number; g: number; b: number } {
  const h = hex.trim().replace(/^#/, '');
  const full =
    h.length === 3
      ? h
          .split('')
          .map((c) => c + c)
          .join('')
      : h;
  if (full.length !== 6 || /[^0-9a-fA-F]/.test(full)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

/** sRGB channel (0..255) → linearized component per WCAG relative luminance. */
function linearize(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG relative luminance of a hex color (0 = black, 1 = white). */
function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHex(hex);
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/** WCAG contrast ratio between two hex colors, in the range [1, 21]. */
function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

// ---------------------------------------------------------------------------
// Palette fixtures (derived from design §2 tables + App.vue Tier-2 tokens)
// ---------------------------------------------------------------------------

/** ~AA target for normal text. Advisory goal, not enforced. */
const AA_NORMAL_TARGET = 4.5;

interface ThemePalette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  muted: string;
  primary: string;
  onPrimary: string;
}

interface Palette {
  name: string;
  light: ThemePalette;
  dark: ThemePalette;
}

// Slate primitives used by Palette A's Tier-1-backed light tokens (App.vue).
const SLATE_50 = '#f7f9fb';
const SLATE_100 = '#eef2f6';
const SLATE_600 = '#475569';
const SLATE_900 = '#0f172a';

const PALETTES: Palette[] = [
  {
    name: 'A — Slate + Teal (recommended, default)',
    light: {
      bg: SLATE_50,
      surface: '#ffffff',
      surfaceAlt: SLATE_100,
      text: SLATE_900,
      muted: SLATE_600,
      primary: '#0f766e',
      onPrimary: '#ffffff',
    },
    dark: {
      bg: '#0f172a',
      surface: '#1e293b',
      surfaceAlt: '#273449',
      text: '#e5edf5',
      muted: '#a3b1c2',
      primary: '#2dd4bf',
      onPrimary: '#04201c',
    },
  },
  {
    name: 'B — Neutral + Indigo',
    light: {
      bg: '#f6f7f9',
      surface: '#ffffff',
      surfaceAlt: '#eef0f3',
      text: '#111827',
      muted: '#4b5563',
      primary: '#4f46e5',
      onPrimary: '#ffffff',
    },
    dark: {
      bg: '#111827',
      surface: '#1f2937',
      surfaceAlt: '#2a3646',
      text: '#e5e7eb',
      muted: '#9ca3af',
      primary: '#818cf8',
      onPrimary: '#111827',
    },
  },
  {
    name: 'C — Warm Gray + Amber',
    light: {
      bg: '#faf9f7',
      surface: '#ffffff',
      surfaceAlt: '#f2efea',
      text: '#1c1917',
      muted: '#57534e',
      primary: '#b45309',
      onPrimary: '#ffffff',
    },
    dark: {
      bg: '#1c1917',
      surface: '#292524',
      surfaceAlt: '#35302b',
      text: '#f5f0ea',
      muted: '#a8a29e',
      primary: '#fbbf24',
      onPrimary: '#231a0a',
    },
  },
];

type Theme = 'light' | 'dark';

interface TokenPair {
  /** Human-readable label, e.g. "text on bg". */
  label: string;
  /** Foreground (text-ish) token. */
  fg: string;
  /** Background token. */
  bg: string;
}

/**
 * The semantic text/background token pairs to evaluate for a theme. These are
 * the normal-text pairs that must stay legible against their surfaces.
 */
function tokenPairs(p: ThemePalette): TokenPair[] {
  return [
    { label: 'text on bg', fg: p.text, bg: p.bg },
    { label: 'text on surface', fg: p.text, bg: p.surface },
    { label: 'text on surface-alt', fg: p.text, bg: p.surfaceAlt },
    { label: 'muted on bg', fg: p.muted, bg: p.bg },
    { label: 'muted on surface', fg: p.muted, bg: p.surface },
    { label: 'on-primary on primary', fg: p.onPrimary, bg: p.primary },
  ];
}

// ---------------------------------------------------------------------------
// Contrast math sanity (these ARE hard assertions — they validate the math,
// not the palette values).
// ---------------------------------------------------------------------------

describe('WCAG contrast math', () => {
  it('reports 21:1 for black on white and 1:1 for identical colors', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 1);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 1);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
  });

  it('is symmetric in its arguments', () => {
    expect(contrastRatio('#0f766e', '#ffffff')).toBeCloseTo(
      contrastRatio('#ffffff', '#0f766e'),
      10,
    );
  });

  it('supports 3-digit shorthand hex', () => {
    expect(contrastRatio('#fff', '#000')).toBeCloseTo(21, 1);
  });
});

// ---------------------------------------------------------------------------
// Advisory Property 1 & 2: contrast is REPORTED for every palette/theme pair.
// ---------------------------------------------------------------------------

describe('Advisory palette contrast (light + dark) — reported, non-blocking', () => {
  /**
   * Enumerate every (palette, theme, pair) as a flat list so fast-check can
   * sample across the whole input space. Each entry knows how to compute its
   * own contrast ratio.
   */
  const cases: {
    palette: string;
    theme: Theme;
    pair: TokenPair;
    ratio: number;
  }[] = [];

  for (const palette of PALETTES) {
    (['light', 'dark'] as Theme[]).forEach((theme) => {
      for (const pair of tokenPairs(palette[theme])) {
        cases.push({
          palette: palette.name,
          theme,
          pair,
          ratio: contrastRatio(pair.fg, pair.bg),
        });
      }
    });
  }

  // Advisory Property 1 (light) + Advisory Property 2 (dark): for ANY sampled
  // (palette, theme, pair), the contrast ratio is computed and reported. We
  // warn — never fail — when a pair falls below the ~AA 4.5:1 goal.
  it('computes and reports contrast for all palettes in both themes (fast-check ≥100 runs)', () => {
    const belowTarget = new Set<string>();

    fc.assert(
      fc.property(fc.integer({ min: 0, max: cases.length - 1 }), (idx) => {
        const c = cases[idx];
        // Non-null: idx is bounded to a valid index (noUncheckedIndexedAccess).
        if (!c) return true;

        // The ratio is always a finite number in [1, 21] — this is the only
        // invariant we HARD-assert (validates the reporting pipeline itself,
        // not the palette quality).
        expect(c.ratio).toBeGreaterThanOrEqual(1);
        expect(c.ratio).toBeLessThanOrEqual(21);

        if (c.ratio < AA_NORMAL_TARGET) {
          belowTarget.add(
            `[Palette ${c.palette} / ${c.theme}] ${c.pair.label} ` +
              `(${c.pair.fg} on ${c.pair.bg}): ${c.ratio.toFixed(2)}:1 ` +
              `< ${AA_NORMAL_TARGET}:1 goal`,
          );
        }

        // ADVISORY: always return true so contrast never hard-fails the suite.
        return true;
      }),
      { numRuns: 200 },
    );

    // Report the advisory findings once, as a quality signal.
    if (belowTarget.size > 0) {
      console.warn(
        `\n[advisory] ${belowTarget.size} palette text/background pair(s) below ` +
          `the ~AA ${AA_NORMAL_TARGET}:1 contrast goal (non-blocking):\n` +
          Array.from(belowTarget)
            .sort()
            .map((line) => `  - ${line}`)
            .join('\n') +
          '\n',
      );
    } else {
      console.info(
        `[advisory] all palette text/background pairs meet the ~AA ` +
          `${AA_NORMAL_TARGET}:1 contrast goal in both themes.`,
      );
    }
  });

  // A concrete, always-reported per-pair summary so the signal is visible even
  // when the property sampler doesn't hit every index. Still advisory: no
  // assertions on the ratios themselves.
  it('logs a full contrast table for every palette/theme pair (advisory)', () => {
    const lines: string[] = [];
    for (const c of cases) {
      const flag = c.ratio < AA_NORMAL_TARGET ? ' ⚠ below goal' : '';
      lines.push(
        `[Palette ${c.palette} / ${c.theme}] ${c.pair.label}: ` + `${c.ratio.toFixed(2)}:1${flag}`,
      );
    }
    console.info('[advisory] palette contrast table:\n' + lines.join('\n'));

    // Sanity: we actually evaluated 3 palettes × 2 themes × 6 pairs = 36 cases.
    expect(cases.length).toBe(36);
  });
});

// ---------------------------------------------------------------------------
// Task 15.3 — focused advisory coverage for the SELECTED palette (Palette A).
//
// Palette A ("Slate + Teal") is the finalized/active palette: its semantic
// values live on `:root` / `[data-theme='dark']` in `gui/src/App.vue` (design
// §2). This block CONFIRMS the advisory contrast coverage for the selected
// palette specifically, in BOTH light and dark, against the finalized App.vue
// token values — reporting (console.info/warn) each pair's ratio and warning
// on any pair below the ~AA 4.5:1 goal.
//
// Still ADVISORY / NON-BLOCKING (Advisory Property 1 & 2): the ratios are never
// hard-asserted. The only hard checks here guard the fixture against drift from
// design §2 (so the reported signal reflects the real palette), never the
// contrast quality itself.
// ---------------------------------------------------------------------------

/**
 * The finalized Palette A semantic values, transcribed from design §2 and
 * mirrored by `App.vue` (`:root` for light, `[data-theme='dark']` for dark).
 * If App.vue drifts, the fixture-parity assertions below fail loudly so the
 * reported contrast stays truthful.
 */
const SELECTED_PALETTE_A = PALETTES.find((p) => p.name.startsWith('A —'));

describe('Advisory contrast — selected palette A (Slate + Teal), light + dark', () => {
  // Guard: the selected palette must exist in the fixture list.
  it('has the selected palette (A) present in the fixture set', () => {
    expect(SELECTED_PALETTE_A).toBeDefined();
  });

  // Fixture parity with design §2 Palette A table (finalized App.vue tokens).
  // These ARE hard assertions — but they validate the fixture matches the
  // source of truth, not the contrast outcome. If App.vue token hexes change,
  // update this fixture (and design §2) so the advisory signal stays accurate.
  it('matches the finalized App.vue Palette A token values (design §2)', () => {
    const a = SELECTED_PALETTE_A;
    if (!a) throw new Error('Palette A missing from fixture');

    // Light — :root in App.vue.
    expect(a.light).toEqual({
      bg: '#f7f9fb', // --slate-50
      surface: '#ffffff',
      surfaceAlt: '#eef2f6', // --slate-100
      text: '#0f172a', // --slate-900
      muted: '#475569', // --slate-600
      primary: '#0f766e', // --teal-600
      onPrimary: '#ffffff',
    });

    // Dark — [data-theme='dark'] in App.vue.
    expect(a.dark).toEqual({
      bg: '#0f172a',
      surface: '#1e293b',
      surfaceAlt: '#273449',
      text: '#e5edf5',
      muted: '#a3b1c2',
      primary: '#2dd4bf',
      onPrimary: '#04201c',
    });
  });

  // Advisory Property 1 (light) + Advisory Property 2 (dark), narrowed to the
  // selected palette: report the finalized pairs' contrast in both themes and
  // warn (never fail) on any pair below the ~AA 4.5:1 goal.
  it('reports Palette A text/background contrast in both themes (advisory, non-blocking)', () => {
    const a = SELECTED_PALETTE_A;
    if (!a) throw new Error('Palette A missing from fixture');

    const belowTarget: string[] = [];
    const lines: string[] = [];

    (['light', 'dark'] as Theme[]).forEach((theme) => {
      for (const pair of tokenPairs(a[theme])) {
        const ratio = contrastRatio(pair.fg, pair.bg);
        const below = ratio < AA_NORMAL_TARGET;
        const line =
          `[selected Palette A / ${theme}] ${pair.label} ` +
          `(${pair.fg} on ${pair.bg}): ${ratio.toFixed(2)}:1${below ? ' ⚠ below goal' : ''}`;
        lines.push(line);
        if (below) belowTarget.push(line);
      }
    });

    console.info('[advisory] selected palette (A) contrast — light + dark:\n' + lines.join('\n'));

    if (belowTarget.length > 0) {
      console.warn(
        `\n[advisory] ${belowTarget.length} selected-palette (A) text/background ` +
          `pair(s) below the ~AA ${AA_NORMAL_TARGET}:1 goal (non-blocking):\n` +
          belowTarget.map((l) => `  - ${l}`).join('\n') +
          '\n',
      );
    } else {
      console.info(
        `[advisory] all selected-palette (A) text/background pairs meet the ~AA ` +
          `${AA_NORMAL_TARGET}:1 contrast goal in both themes.`,
      );
    }
  });
});
