/**
 * Property + example tests for the Template_Engine's track-sizing emission
 * (Flexible Layouts, Task 8).
 *
 * Covers Correctness Properties 1–5:
 *   1. Equal-share rendering is byte-identical to the legacy `repeat(N, 1fr)`.
 *   2. Explicit percentages render as ordered `fr` tracks.
 *   3. Missing or invalid axis percentages fall back to equal tracks (and the
 *      invalid case fires the `onInvalidAxis` diagnostic for logging).
 *   4. Slot placement always equals the base preset's grid geometry.
 *   5. Divider percentages are resolution-independent.
 *
 * Plus examples: an unequal-percentage dashboard renders explicit `fr`; a
 * built-in-backed (equal-share) dashboard renders `repeat(N, 1fr)`; the
 * conversion/dithering pipeline consults no layout geometry.
 *
 * Validates: Requirements 6.6, 10.1, 11.1, 11.2, 11.3, 11.4, 11.5, 13.3, 13.4
 */

import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

import sharp from 'sharp';
import {
  renderDashboardHtml,
  type OnInvalidAxis,
  type RenderDashboardInput,
} from './templateEngine.js';
import { applyConversionPipeline, computeDataHash } from './pipeline.js';
import {
  LAYOUT_TEMPLATES,
  LAYOUT_TEMPLATE_KEYS,
  type LayoutTemplateKey,
} from '../dashboards/layoutTemplates.js';
import { equalShareDividers } from '../layouts/dividers.js';

/** Builds a minimal valid dashboard input with no slot assignments. */
function makeInput(
  overrides: Partial<RenderDashboardInput> & { layoutTemplate: LayoutTemplateKey },
): RenderDashboardInput {
  return {
    dashboardId: 1,
    resolutionWidth: 800,
    resolutionHeight: 480,
    slots: [],
    ...overrides,
  };
}

/** Extracts the emitted `grid-template-columns` value (without trailing `;`). */
function extractColumns(html: string): string {
  const match = /grid-template-columns:\s*([^;]+);/.exec(html);
  if (!match) throw new Error('grid-template-columns not found in output');
  return match[1]!;
}

/** Extracts the emitted `grid-template-rows` value (without trailing `;`). */
function extractRows(html: string): string {
  const match = /grid-template-rows:\s*([^;]+);/.exec(html);
  if (!match) throw new Error('grid-template-rows not found in output');
  return match[1]!;
}

/** All per-slot `grid-column`/`grid-row` placement strings, in slot order. */
function extractSlotPlacements(html: string): string[] {
  return [...html.matchAll(/style="(grid-column:[^"]+)"/g)].map((m) => m[1]!);
}

describe('Template_Engine track sizing (Properties 1–5)', () => {
  // --- Property 1: equal-share is byte-identical to the legacy output -------
  describe('Property 1: equal-share rendering is byte-identical to legacy output', () => {
    it('emits exactly repeat(N, 1fr) for every preset given its equal-share percentages', () => {
      fc.assert(
        fc.property(fc.constantFrom(...LAYOUT_TEMPLATE_KEYS), (key) => {
          const template = LAYOUT_TEMPLATES[key];
          const { columnSizes, rowSizes } = equalShareDividers(key);
          const html = renderDashboardHtml(
            makeInput({ layoutTemplate: key, columnSizes, rowSizes }),
          );
          expect(extractColumns(html)).toBe(`repeat(${template.columns}, 1fr)`);
          expect(extractRows(html)).toBe(`repeat(${template.rows}, 1fr)`);
        }),
        { numRuns: 200 },
      );
    });

    it('golden: each preset emits the exact legacy strings', () => {
      for (const key of LAYOUT_TEMPLATE_KEYS) {
        const template = LAYOUT_TEMPLATES[key];
        const { columnSizes, rowSizes } = equalShareDividers(key);
        const html = renderDashboardHtml(makeInput({ layoutTemplate: key, columnSizes, rowSizes }));
        expect(html).toContain(`grid-template-columns: repeat(${template.columns}, 1fr);`);
        expect(html).toContain(`grid-template-rows: repeat(${template.rows}, 1fr);`);
      }
    });

    it('byte-identical: a dashboard without percentages matches one with equal-share percentages', () => {
      for (const key of LAYOUT_TEMPLATE_KEYS) {
        const { columnSizes, rowSizes } = equalShareDividers(key);
        const withSizes = renderDashboardHtml(
          makeInput({ layoutTemplate: key, columnSizes, rowSizes }),
        );
        const withoutSizes = renderDashboardHtml(makeInput({ layoutTemplate: key }));
        expect(withSizes).toBe(withoutSizes);
      }
    });
  });

  // --- Property 2: explicit percentages render as ordered fr tracks ---------
  describe('Property 2: explicit percentages render as ordered fr tracks', () => {
    it('emits p1fr p2fr … preserving input order for any valid non-equal axis', () => {
      // Presets whose axes have >= 2 tracks so an unequal split is possible.
      const multiTrack: LayoutTemplateKey[] = ['2x1', '1x2', '1x3', '2x2'];
      fc.assert(
        fc.property(
          fc.constantFrom(...multiTrack),
          fc.integer({ min: 1, max: 1000 }),
          (key, seed) => {
            const template = LAYOUT_TEMPLATES[key];
            // Build a non-equal, valid axis summing to 100 (each > 0). A
            // single-track axis has only the equal-share value `[100]`, so for
            // those the engine (correctly) emits the legacy `repeat(1, 1fr)`;
            // the explicit-`fr` assertion only applies to axes with >= 2 tracks.
            const columnSizes = unequalAxis(template.columns, seed);
            const rowSizes = unequalAxis(template.rows, seed + 7);
            const html = renderDashboardHtml(
              makeInput({ layoutTemplate: key, columnSizes, rowSizes }),
            );
            const expectAxis = (sizes: number[], trackCount: number) =>
              trackCount > 1 ? sizes.map((p) => `${p}fr`).join(' ') : `repeat(${trackCount}, 1fr)`;
            expect(extractColumns(html)).toBe(expectAxis(columnSizes, template.columns));
            expect(extractRows(html)).toBe(expectAxis(rowSizes, template.rows));
          },
        ),
        { numRuns: 200 },
      );
    });

    it('example: an unequal-percentage 2x1 dashboard renders explicit fr tracks', () => {
      const html = renderDashboardHtml(
        makeInput({ layoutTemplate: '2x1', columnSizes: [70, 30], rowSizes: [100] }),
      );
      expect(extractColumns(html)).toBe('70fr 30fr');
      // Single-track equal-share row stays byte-identical legacy form.
      expect(extractRows(html)).toBe('repeat(1, 1fr)');
    });
  });

  // --- Property 3: missing/invalid → equal tracks (+ log on invalid) --------
  describe('Property 3: missing or invalid axis percentages fall back to equal tracks', () => {
    it('missing percentages → repeat(N, 1fr), never firing the diagnostic', () => {
      fc.assert(
        fc.property(fc.constantFrom(...LAYOUT_TEMPLATE_KEYS), (key) => {
          const template = LAYOUT_TEMPLATES[key];
          const onInvalid = vi.fn<OnInvalidAxis>();
          const html = renderDashboardHtml(
            makeInput({ layoutTemplate: key }),
            '/static',
            onInvalid,
          );
          expect(extractColumns(html)).toBe(`repeat(${template.columns}, 1fr)`);
          expect(extractRows(html)).toBe(`repeat(${template.rows}, 1fr)`);
          expect(onInvalid).not.toHaveBeenCalled();
        }),
        { numRuns: 200 },
      );
    });

    it('the seeded equal-share defaults of every preset are valid: no diagnostic fired', () => {
      // Regression: the 3-track default [33.33, 33.33, 33.33] sums to 99.99,
      // which used to be rejected and logged a warning on every render.
      for (const key of LAYOUT_TEMPLATE_KEYS) {
        const template = LAYOUT_TEMPLATES[key];
        const { columnSizes, rowSizes } = equalShareDividers(key);
        const onInvalid = vi.fn<OnInvalidAxis>();
        const html = renderDashboardHtml(
          makeInput({ layoutTemplate: key, columnSizes, rowSizes }),
          '/static',
          onInvalid,
        );
        expect(onInvalid, key).not.toHaveBeenCalled();
        expect(extractColumns(html)).toBe(`repeat(${template.columns}, 1fr)`);
        expect(extractRows(html)).toBe(`repeat(${template.rows}, 1fr)`);
      }
    });

    it('invalid percentages → repeat(N, 1fr) and fires onInvalidAxis for that axis', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...LAYOUT_TEMPLATE_KEYS),
          fc.constantFrom<'columns' | 'rows'>('columns', 'rows'),
          fc.constantFrom<'count' | 'nonpositive' | 'badsum'>('count', 'nonpositive', 'badsum'),
          (key, axis, kind) => {
            const template = LAYOUT_TEMPLATES[key];
            const trackCount = axis === 'columns' ? template.columns : template.rows;
            const invalid = invalidAxis(trackCount, kind);
            // Keep the *other* axis valid (equal-share) so only one fires.
            const otherValid =
              axis === 'columns'
                ? equalShareDividers(key).rowSizes
                : equalShareDividers(key).columnSizes;

            const onInvalid = vi.fn<OnInvalidAxis>();
            const html = renderDashboardHtml(
              makeInput({
                layoutTemplate: key,
                columnSizes: axis === 'columns' ? invalid : otherValid,
                rowSizes: axis === 'rows' ? invalid : otherValid,
              }),
              '/static',
              onInvalid,
            );

            const emitted = axis === 'columns' ? extractColumns(html) : extractRows(html);
            expect(emitted).toBe(`repeat(${trackCount}, 1fr)`);
            // Diagnostic fired exactly for the invalid axis.
            expect(onInvalid).toHaveBeenCalledWith(axis, invalid, trackCount);
            const axesCalled = onInvalid.mock.calls.map((c) => c[0]);
            expect(axesCalled).toContain(axis);
          },
        ),
        { numRuns: 200 },
      );
    });

    it('example: a built-in-backed (equal-share) dashboard renders repeat(N, 1fr)', () => {
      const { columnSizes, rowSizes } = equalShareDividers('2x2');
      const html = renderDashboardHtml(makeInput({ layoutTemplate: '2x2', columnSizes, rowSizes }));
      expect(extractColumns(html)).toBe('repeat(2, 1fr)');
      expect(extractRows(html)).toBe('repeat(2, 1fr)');
    });

    it('example: the 1x3 built-in 33.33 axis is detected as equal and renders repeat(3, 1fr)', () => {
      const { columnSizes, rowSizes } = equalShareDividers('1x3');
      expect(rowSizes).toEqual([33.33, 33.33, 33.33]);
      const html = renderDashboardHtml(makeInput({ layoutTemplate: '1x3', columnSizes, rowSizes }));
      expect(extractRows(html)).toBe('repeat(3, 1fr)');
    });
  });

  // --- Property 4: slot placement equals the base preset geometry -----------
  describe('Property 4: slot placement always equals the base preset grid geometry', () => {
    it('emits grid-column/grid-row line numbers from the registry regardless of percentages', () => {
      fc.assert(
        fc.property(
          fc.constantFrom(...LAYOUT_TEMPLATE_KEYS),
          fc.integer({ min: 1, max: 1000 }),
          fc.boolean(),
          (key, seed, useExplicit) => {
            const template = LAYOUT_TEMPLATES[key];
            const sizes = useExplicit
              ? {
                  columnSizes: unequalAxis(template.columns, seed),
                  rowSizes: unequalAxis(template.rows, seed + 3),
                }
              : {};
            const html = renderDashboardHtml(makeInput({ layoutTemplate: key, ...sizes }));

            const expected = template.slots.map(
              (geo) =>
                `grid-column: ${geo.colStart} / ${geo.colEnd}; grid-row: ${geo.rowStart} / ${geo.rowEnd};`,
            );
            expect(extractSlotPlacements(html)).toEqual(expected);
          },
        ),
        { numRuns: 200 },
      );
    });
  });

  // --- Property 5: divider percentages are resolution-independent -----------
  describe('Property 5: divider percentages are resolution-independent', () => {
    it('emits the identical track-sizing strings across any two resolutions', () => {
      fc.assert(
        fc.property(
          fc.constantFrom<LayoutTemplateKey>('2x1', '1x2', '1x3', '2x2'),
          fc.integer({ min: 1, max: 1000 }),
          fc.integer({ min: 100, max: 4000 }),
          fc.integer({ min: 100, max: 4000 }),
          fc.integer({ min: 100, max: 4000 }),
          fc.integer({ min: 100, max: 4000 }),
          (key, seed, w1, h1, w2, h2) => {
            const template = LAYOUT_TEMPLATES[key];
            const columnSizes = unequalAxis(template.columns, seed);
            const rowSizes = unequalAxis(template.rows, seed + 1);
            const htmlA = renderDashboardHtml(
              makeInput({
                layoutTemplate: key,
                columnSizes,
                rowSizes,
                resolutionWidth: w1,
                resolutionHeight: h1,
              }),
            );
            const htmlB = renderDashboardHtml(
              makeInput({
                layoutTemplate: key,
                columnSizes,
                rowSizes,
                resolutionWidth: w2,
                resolutionHeight: h2,
              }),
            );
            // The emitted track-sizing strings are byte-identical across sizes.
            expect(extractColumns(htmlA)).toBe(extractColumns(htmlB));
            expect(extractRows(htmlA)).toBe(extractRows(htmlB));
          },
        ),
        { numRuns: 200 },
      );
    });
  });
});

describe('Conversion pipeline consults no layout geometry (Example 11.6)', () => {
  it('produces byte-identical output irrespective of any layout/divider state', async () => {
    // The conversion/dithering pipeline operates purely on the screenshot
    // raster and the device render profile — it accepts no layout template or
    // Divider_Percentages argument. Converting the same raster twice (there is
    // no layout parameter to vary) yields byte-identical output, confirming
    // conversion is independent of layout geometry (Req 11.6).
    const width = 32;
    const height = 16;
    const raw = Buffer.alloc(width * height);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 7) % 256;
    const screenshot = await sharp(raw, { raw: { width, height, channels: 1 } })
      .png()
      .toBuffer();

    const a = await applyConversionPipeline(screenshot, width, height, '1bit-mono', 'dither');
    const b = await applyConversionPipeline(screenshot, width, height, '1bit-mono', 'dither');

    expect(computeDataHash(a)).toBe(computeDataHash(b));
  });
});

// ---------------------------------------------------------------------------
// Generators / helpers
// ---------------------------------------------------------------------------

/**
 * Produces a valid, non-equal percentage axis of the given track count: each
 * track strictly positive, summing to exactly 100, and NOT all equal (so it
 * exercises the explicit-`fr` branch). For a single-track axis the only valid
 * array is `[100]`, which is unavoidably equal-share — callers only use this
 * for axes with >= 2 tracks where a non-equal split exists.
 */
function unequalAxis(trackCount: number, seed: number): number[] {
  if (trackCount === 1) {
    return [100];
  }
  // Deterministic, bounded, non-equal integer split summing to 100 with each
  // track >= 10 (well within the engine's validity rules).
  const base = Math.floor(100 / trackCount);
  const sizes = Array.from({ length: trackCount }, () => base);
  // Skew the first two tracks to break equality while preserving the sum.
  const skew = 1 + (seed % Math.max(1, base - 10));
  sizes[0] = base - skew;
  sizes[1] = base + skew;
  // Dump any rounding remainder onto the last track so the sum is exactly 100.
  const sum = sizes.reduce((a, b) => a + b, 0);
  sizes[trackCount - 1] = sizes[trackCount - 1]! + (100 - sum);
  return sizes;
}

/**
 * Produces an axis that is *invalid* for `trackCount` in one of three ways:
 *   - 'count'       → wrong number of tracks (count mismatch)
 *   - 'nonpositive' → right count but contains a non-positive value
 *   - 'badsum'      → right count, all positive, but the sum ≠ 100
 */
function invalidAxis(trackCount: number, kind: 'count' | 'nonpositive' | 'badsum'): number[] {
  switch (kind) {
    case 'count': {
      // One extra equal-share track → count mismatch.
      const share = 100 / (trackCount + 1);
      return Array.from({ length: trackCount + 1 }, () => share);
    }
    case 'nonpositive': {
      const sizes = Array.from({ length: trackCount }, () => 100 / trackCount);
      sizes[0] = 0; // zero is not strictly positive
      return sizes;
    }
    case 'badsum':
    default: {
      // Right count, all positive, but the sum is clearly off 100.
      return Array.from({ length: trackCount }, () => 20);
    }
  }
}

// --- Req 10.1: empty-slot placeholder background per render mode -----------
//
// Device renders must NOT emit the `#f5f5f5` empty-slot background (it dithers
// into full-screen noise on the panel); dashboard previews MUST emit it so the
// editor shows where unassigned slots are. `makeInput` leaves `slots` empty, so
// every slot is an empty `.slot-empty` div, exercising the placeholder rule.
describe('empty-slot placeholder CSS per mode (Req 10.1)', () => {
  const EMPTY_SLOT_CSS = '.slot-empty {\n  background: #f5f5f5;\n}';

  it("emits the #f5f5f5 .slot-empty background in mode: 'preview'", () => {
    const html = renderDashboardHtml(makeInput({ layoutTemplate: 'single', mode: 'preview' }));
    expect(html).toContain(EMPTY_SLOT_CSS);
    // The empty slot div is present so the rule actually applies to something.
    expect(html).toContain('class="slot slot-empty"');
  });

  it("omits the .slot-empty background in mode: 'device'", () => {
    const html = renderDashboardHtml(makeInput({ layoutTemplate: 'single', mode: 'device' }));
    expect(html).not.toContain(EMPTY_SLOT_CSS);
    expect(html).not.toContain('background: #f5f5f5');
    // The empty slot div itself is still emitted; only its background differs.
    expect(html).toContain('class="slot slot-empty"');
  });

  it('defaults to device hygiene when mode is omitted (no placeholder)', () => {
    const html = renderDashboardHtml(makeInput({ layoutTemplate: 'single' }));
    expect(html).not.toContain('background: #f5f5f5');
  });
});
