/**
 * Unit tests for the Render_Fingerprint helpers (Requirements 6.2, 6.3, 6.4;
 * Correctness Property 7).
 *
 * Covers:
 * - `stableStringify`: key-order invariance (recursively) and array-order
 *   preservation; `undefined`-valued properties are dropped like JSON.stringify.
 * - `computeRenderFingerprint`: stable under key reordering, and changes when
 *   any fingerprinted input category changes (layout, box styles, language,
 *   slot index/type/config/data, device profile).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeRenderFingerprint, stableStringify } from './fingerprint.js';
import type { DeviceRenderProfile } from './pipeline.js';
import type { RenderSnapshot } from './renderSnapshot.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseSnapshot(): RenderSnapshot {
  return {
    dashboardId: 1,
    deviceId: 2,
    width: 800,
    height: 480,
    slots: [
      {
        slotIndex: 0,
        widgetType: 'static_text',
        config: { text: 'hello', align: 'center' },
        data: { rendered: 'hello' },
      },
      {
        slotIndex: 1,
        widgetType: 'clock',
        config: { format: '24h' },
        data: { time: '12:00' },
      },
    ],
    layout: {
      layoutTemplate: '2x1',
      columnSizes: [50, 50],
    },
    box: {
      boxBorderStyle: 'solid',
      boxBorderWidth: 1,
      boxBorderColor: '#000000',
      boxBackground: '#ffffff',
    },
    language: 'en',
  };
}

function baseProfile(): DeviceRenderProfile {
  return {
    colorModel: '1bit-mono',
    conversionAlgorithm: 'threshold',
    conversionThreshold: 128,
    imageFormat: 'png',
    jpegQuality: 80,
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
  };
}

// ---------------------------------------------------------------------------
// stableStringify
// ---------------------------------------------------------------------------

describe('stableStringify', () => {
  it('is invariant under top-level key ordering', () => {
    const a = { b: 1, a: 2, c: 3 };
    const b = { c: 3, a: 2, b: 1 };
    expect(stableStringify(a)).toBe(stableStringify(b));
  });

  it('sorts keys recursively (nested objects and objects inside arrays)', () => {
    const a = { outer: { y: 1, x: 2 }, list: [{ q: 1, p: 2 }] };
    const b = { list: [{ p: 2, q: 1 }], outer: { x: 2, y: 1 } };
    expect(stableStringify(a)).toBe(stableStringify(b));
  });

  it('preserves array element order (order is meaningful)', () => {
    expect(stableStringify([1, 2, 3])).not.toBe(stableStringify([3, 2, 1]));
  });

  it('drops undefined-valued properties like JSON.stringify', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe(stableStringify({ a: 1 }));
  });

  it('serialises primitives and null as plain JSON', () => {
    expect(stableStringify(42)).toBe('42');
    expect(stableStringify('x')).toBe('"x"');
    expect(stableStringify(null)).toBe('null');
    expect(stableStringify(true)).toBe('true');
  });
});

// ---------------------------------------------------------------------------
// computeRenderFingerprint
// ---------------------------------------------------------------------------

describe('computeRenderFingerprint', () => {
  it('returns a 64-char sha256 hex digest', () => {
    const fp = computeRenderFingerprint(baseSnapshot(), baseProfile());
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for identical inputs', () => {
    expect(computeRenderFingerprint(baseSnapshot(), baseProfile())).toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('is invariant under key reordering within slot config/data and box styles (Property 7)', () => {
    const reordered = baseSnapshot();
    // Rebuild the first slot's config with keys in the opposite order.
    reordered.slots[0]!.config = { align: 'center', text: 'hello' };
    reordered.box = {
      boxBackground: '#ffffff',
      boxBorderColor: '#000000',
      boxBorderWidth: 1,
      boxBorderStyle: 'solid',
    };
    expect(computeRenderFingerprint(reordered, baseProfile())).toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when a slot config changes', () => {
    const changed = baseSnapshot();
    changed.slots[0]!.config = { text: 'goodbye', align: 'center' };
    expect(computeRenderFingerprint(changed, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when a slot data value changes', () => {
    const changed = baseSnapshot();
    changed.slots[1]!.data = { time: '13:00' };
    expect(computeRenderFingerprint(changed, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when a slot index or type changes', () => {
    const idxChanged = baseSnapshot();
    idxChanged.slots[0]!.slotIndex = 5;
    expect(computeRenderFingerprint(idxChanged, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );

    const typeChanged = baseSnapshot();
    typeChanged.slots[0]!.widgetType = 'countdown';
    expect(computeRenderFingerprint(typeChanged, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when the layout changes', () => {
    const changed = baseSnapshot();
    changed.layout = { layoutTemplate: 'single', columnSizes: undefined };
    expect(computeRenderFingerprint(changed, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when box styles change', () => {
    const changed = baseSnapshot();
    changed.box.boxBorderWidth = 4;
    expect(computeRenderFingerprint(changed, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when the document language changes', () => {
    const changed = baseSnapshot();
    changed.language = 'it';
    expect(computeRenderFingerprint(changed, baseProfile())).not.toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });

  it('changes when the device profile changes (each relevant field)', () => {
    const snapshot = baseSnapshot();
    const base = computeRenderFingerprint(snapshot, baseProfile());

    const variants: Array<Partial<DeviceRenderProfile>> = [
      { colorModel: 'full-color' },
      { conversionAlgorithm: 'dither' },
      { conversionThreshold: 200 },
      { imageFormat: 'bmp24' },
      { imageFormat: 'bmp8' },
      { jpegQuality: 60 },
      { resolutionWidth: 640 },
      { resolutionHeight: 384 },
      { orientation: 'portrait' },
    ];

    for (const override of variants) {
      const fp = computeRenderFingerprint(snapshot, { ...baseProfile(), ...override });
      expect(fp).not.toBe(base);
    }
  });

  it('does NOT change when non-fingerprinted snapshot fields differ (ids, width/height)', () => {
    // width/height and dashboardId/deviceId are not part of the fingerprint
    // payload (resolution comes in via the device profile instead), so varying
    // them alone must not alter the digest.
    const changed = baseSnapshot();
    changed.dashboardId = 999;
    changed.deviceId = 888;
    changed.width = 1;
    changed.height = 1;
    expect(computeRenderFingerprint(changed, baseProfile())).toBe(
      computeRenderFingerprint(baseSnapshot(), baseProfile()),
    );
  });
});

// ---------------------------------------------------------------------------
// RENDER_VERSION sensitivity (Req 6.2)
// ---------------------------------------------------------------------------
//
// The fingerprint folds in the RENDER_VERSION constant so that a deployment
// which changes the HTML/CSS output (same inputs, new markup) invalidates every
// cached fingerprint. RENDER_VERSION is a module-level constant in
// templateEngine, so we prove sensitivity by re-importing the fingerprint
// module against a mocked templateEngine that reports a different version and
// asserting the digest for identical inputs differs.

describe('computeRenderFingerprint — RENDER_VERSION sensitivity (Req 6.2)', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('./templateEngine.js');
  });

  it('changes when RENDER_VERSION changes (identical snapshot + profile)', async () => {
    // Baseline digest from the real module (RENDER_VERSION = '1').
    const base = computeRenderFingerprint(baseSnapshot(), baseProfile());

    // Re-import the fingerprint module with templateEngine mocked to a bumped
    // version. Only RENDER_VERSION differs; all other inputs are identical.
    vi.resetModules();
    vi.doMock('./templateEngine.js', async () => {
      const actual =
        await vi.importActual<typeof import('./templateEngine.js')>('./templateEngine.js');
      return { ...actual, RENDER_VERSION: 'bumped-version-999' };
    });

    const { computeRenderFingerprint: bumpedCompute } = await import('./fingerprint.js');
    const bumped = bumpedCompute(baseSnapshot(), baseProfile());

    expect(bumped).toMatch(/^[0-9a-f]{64}$/);
    expect(bumped).not.toBe(base);
  });
});
