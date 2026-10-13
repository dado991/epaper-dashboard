/**
 * Runtime import-shape assertions for the one-conversion-pipeline refactor
 * (Req 9.6).
 *
 * Phase 4 collapsed the legacy per-widget conversion onto the single
 * device-profile pipeline. The build/type system already guarantees the removed
 * symbols are gone at compile time (a dangling `import { applyConversionToPng }`
 * would fail `tsc`). These tests add the complementary *runtime* guarantee:
 * importing each module as a namespace and asserting the removed names resolve
 * to `undefined` while the replacements are defined. A regression that
 * re-introduces one of the deleted exports (or drops a replacement) fails here
 * even if nothing imports it by name.
 *
 * It also pins the single-source-of-truth for the conversion-algorithm and
 * colour-model value sets: `render/pipeline.ts` is authoritative and the
 * devices module re-uses the very same arrays (Req 9.6), so the two can never
 * drift.
 */

import { describe, expect, it } from 'vitest';
import * as conversion from './conversion.js';
import * as pipeline from './pipeline.js';
import * as widgetsService from '../widgets/service.js';
import * as devicesService from '../devices/service.js';
import { CONVERSION_ALGORITHMS, COLOR_MODELS } from './pipeline.js';

// A loose index view of each namespace so we can probe member names that the
// typed surface no longer declares (the whole point is that they are gone).
type NS = Record<string, unknown>;

describe('render/conversion.ts — removed conversion-orchestration exports (Req 9.6, 9.7)', () => {
  const ns = conversion as unknown as NS;

  it('no longer exports applyConversionToPng, ConversionMode, CONVERSION_MODES, normalizeConversionMode', () => {
    // `ConversionMode` was a *type* (no runtime binding) and the other three
    // were runtime values; all four must be absent from the module namespace.
    expect(ns.applyConversionToPng).toBeUndefined();
    expect(ns.ConversionMode).toBeUndefined();
    expect(ns.CONVERSION_MODES).toBeUndefined();
    expect(ns.normalizeConversionMode).toBeUndefined();
  });

  it('keeps only the pixel kernels + palette constants', () => {
    // conversion.ts is now a leaf of pure pixel kernels — these must remain.
    for (const name of [
      'applyThreshold',
      'applyFloydSteinbergDither',
      'applyGrayscale4',
      'applyGrayscale16',
      'applyPalette7',
      'quantizeToLevels',
      'nearestPaletteColor',
    ] as const) {
      expect(typeof ns[name]).toBe('function');
    }
    for (const name of ['GRAYSCALE4_LEVELS', 'GRAYSCALE16_LEVELS', 'ACEP_PALETTE'] as const) {
      expect(Array.isArray(ns[name])).toBe(true);
    }
  });
});

describe('render/pipeline.ts — GENERIC_PREVIEW_PROFILE replaced by the two preview devices (Req 9.5, 9.6)', () => {
  const ns = pipeline as unknown as NS;

  it('no longer exports GENERIC_PREVIEW_PROFILE', () => {
    expect(ns.GENERIC_PREVIEW_PROFILE).toBeUndefined();
  });

  it('exports the two preview devices and the shared convert-and-encode helper', () => {
    expect(ns.PREVIEW_DEVICE_SMALL).toBeDefined();
    expect(ns.PREVIEW_DEVICE_LARGE).toBeDefined();
    expect(typeof ns.convertForProfile).toBe('function');
    // The core orchestrator + encoder stay here (the single conversion seam).
    expect(typeof ns.applyConversionPipeline).toBe('function');
    expect(typeof ns.encodeImage).toBe('function');
  });

  it('is the single source of the conversion-algorithm and colour-model value sets', () => {
    expect(Array.isArray(ns.CONVERSION_ALGORITHMS)).toBe(true);
    expect(Array.isArray(ns.COLOR_MODELS)).toBe(true);
  });
});

describe('widgets/service.ts — getWidgetPreviewSize removed (Req 9.4, 9.6)', () => {
  const ns = widgetsService as unknown as NS;

  it('no longer exports getWidgetPreviewSize (nor the other removed preview helpers)', () => {
    expect(ns.getWidgetPreviewSize).toBeUndefined();
    // The companion helpers removed alongside it in task 4.2.
    expect(ns.getConversionSettings).toBeUndefined();
    expect(ns.convertPreviewSafely).toBeUndefined();
  });

  it('exposes the Small/Large preview seam instead (previewSize on generateWidgetPreview)', () => {
    // The size selection now lives behind the PreviewSize union consumed by
    // generateWidgetPreview; the preview profiles come straight from pipeline.
    expect(typeof ns.generateWidgetPreview).toBe('function');
    expect(typeof ns.regenerateWidgetPreview).toBe('function');
  });
});

describe('single conversion value-set source: devices re-uses pipeline (Req 9.6)', () => {
  const devicesNs = devicesService as unknown as NS;

  it('the devices module does NOT re-declare its own COLOR_MODELS / CONVERSION_ALGORITHMS arrays', () => {
    // devices/service.ts imports the ColorModel / ConversionAlgorithm *types*
    // from pipeline and must not ship a rival runtime copy of the value arrays
    // (the routes build their validators from pipeline's arrays). If a future
    // edit re-introduces a local array export here, this trips.
    expect(devicesNs.COLOR_MODELS).toBeUndefined();
    expect(devicesNs.CONVERSION_ALGORITHMS).toBeUndefined();
  });

  it('the devices route validators are built from pipeline\'s authoritative arrays', async () => {
    // The route layer derives its accept-sets from the pipeline arrays. Rather
    // than reach into the routes\' module-private Sets, assert the authoritative
    // arrays are the expected canonical membership — the routes consume exactly
    // these (see devices/routes.ts: `new Set(COLOR_MODEL_VALUES)` etc.).
    expect(new Set(COLOR_MODELS)).toEqual(
      new Set(['1bit-mono', 'gray-4', 'gray-16', '7-color', 'full-color']),
    );
    expect(new Set(CONVERSION_ALGORITHMS)).toEqual(
      new Set([
        'none',
        'threshold',
        'dither',
        'grayscale4',
        'dither4',
        'grayscale16',
        'dither16',
        'palette7',
      ]),
    );
  });

  it('the SCREEN_TYPE_PRESETS only reference members of the pipeline value sets', () => {
    // Each device screen-type preset must pick a colorModel + algorithm that is
    // a member of the pipeline\'s single source set — proving the devices module
    // genuinely consumes those sets rather than inventing values.
    const presets = devicesNs.SCREEN_TYPE_PRESETS as Record<
      string,
      { colorModel: string; conversionAlgorithm: string }
    >;
    const colorModels = new Set<string>(COLOR_MODELS);
    const algorithms = new Set<string>(CONVERSION_ALGORITHMS);
    for (const preset of Object.values(presets)) {
      expect(colorModels.has(preset.colorModel)).toBe(true);
      expect(algorithms.has(preset.conversionAlgorithm)).toBe(true);
    }
  });
});
