/**
 * Unit tests for the monochrome conversion functions: threshold and
 * Floyd-Steinberg dithering. Tests operate on known pixel fixtures
 * (small synthetic grayscale buffers) and assert the output is strictly
 * 1-bit (every pixel is either 0 or 255).
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import sharp from 'sharp';
import {
  applyThreshold,
  applyFloydSteinbergDither,
  applyGrayscale4,
  applyGrayscale16,
  applyPalette7,
  quantizeToLevels,
  GRAYSCALE4_LEVELS,
  GRAYSCALE16_LEVELS,
  ACEP_PALETTE,
  normalizeConversionMode,
  applyConversionToPng,
  CONVERSION_MODES,
} from './conversion.js';

describe('applyThreshold', () => {
  it('converts pixels above cutoff to 255 and below to 0', () => {
    // 4x1 pixel strip: [0, 127, 128, 255]
    const pixels = Buffer.from([0, 127, 128, 255]);
    const result = applyThreshold(pixels, 4, 1, 128);

    expect(result[0]).toBe(0);   // 0 < 128 -> black
    expect(result[1]).toBe(0);   // 127 < 128 -> black
    expect(result[2]).toBe(255); // 128 >= 128 -> white
    expect(result[3]).toBe(255); // 255 >= 128 -> white
  });

  it('all-white input produces all-white output', () => {
    const pixels = Buffer.alloc(9, 255); // 3x3 all-white
    const result = applyThreshold(pixels, 3, 3);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(255);
    }
  });

  it('all-black input produces all-black output', () => {
    const pixels = Buffer.alloc(9, 0); // 3x3 all-black
    const result = applyThreshold(pixels, 3, 3);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(0);
    }
  });

  it('respects custom cutoff value', () => {
    const pixels = Buffer.from([50, 100, 150, 200]);
    const result = applyThreshold(pixels, 4, 1, 150);

    expect(result[0]).toBe(0);   // 50 < 150
    expect(result[1]).toBe(0);   // 100 < 150
    expect(result[2]).toBe(255); // 150 >= 150
    expect(result[3]).toBe(255); // 200 >= 150
  });

  it('output has only 0 or 255 values for a gradient', () => {
    // Create a 16x1 gradient from 0 to 255
    const pixels = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      pixels[i] = Math.round((i / 15) * 255);
    }

    const result = applyThreshold(pixels, 16, 1);

    for (let i = 0; i < 16; i++) {
      expect(result[i] === 0 || result[i] === 255).toBe(true);
    }
  });

  it('does not mutate the input buffer', () => {
    const pixels = Buffer.from([64, 192]);
    const copy = Buffer.from(pixels);
    applyThreshold(pixels, 2, 1);

    expect(pixels).toEqual(copy);
  });
});

describe('applyFloydSteinbergDither', () => {
  it('output is strictly 1-bit (only 0 or 255)', () => {
    // 4x4 gradient fixture
    const pixels = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      pixels[i] = Math.round((i / 15) * 255);
    }

    const result = applyFloydSteinbergDither(pixels, 4, 4);

    for (let i = 0; i < 16; i++) {
      expect(result[i] === 0 || result[i] === 255).toBe(true);
    }
  });

  it('all-white input produces all-white output', () => {
    const pixels = Buffer.alloc(9, 255); // 3x3
    const result = applyFloydSteinbergDither(pixels, 3, 3);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(255);
    }
  });

  it('all-black input produces all-black output', () => {
    const pixels = Buffer.alloc(9, 0); // 3x3
    const result = applyFloydSteinbergDither(pixels, 3, 3);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(0);
    }
  });

  it('preserves approximate average brightness on a uniform 50% gray', () => {
    // A 10x10 block of 128 (50% gray) should produce roughly half white,
    // half black pixels through dithering.
    const size = 10;
    const pixels = Buffer.alloc(size * size, 128);
    const result = applyFloydSteinbergDither(pixels, size, size);

    let whiteCount = 0;
    for (let i = 0; i < size * size; i++) {
      if (result[i] === 255) whiteCount++;
    }

    // Allow a reasonable margin: 30% to 70% white for a 50% gray input
    const ratio = whiteCount / (size * size);
    expect(ratio).toBeGreaterThan(0.3);
    expect(ratio).toBeLessThan(0.7);
  });

  it('does not mutate the input buffer', () => {
    const pixels = Buffer.from([64, 128, 192, 64, 128, 192, 64, 128, 192]);
    const copy = Buffer.from(pixels);
    applyFloydSteinbergDither(pixels, 3, 3);

    expect(pixels).toEqual(copy);
  });

  it('produces different output than simple threshold for gradient input', () => {
    // Dithering should distribute errors, producing a different pattern than
    // a naive threshold for non-trivial input.
    const pixels = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      pixels[i] = Math.round((i / 15) * 255);
    }

    const thresholded = applyThreshold(pixels, 4, 4);
    const dithered = applyFloydSteinbergDither(pixels, 4, 4);

    // They should not be identical (dithering diffuses error, changing results)
    expect(dithered).not.toEqual(thresholded);
  });

  it('is deterministic for the same input', () => {
    const pixels = Buffer.alloc(25);
    for (let i = 0; i < 25; i++) {
      pixels[i] = (i * 11) % 256;
    }

    const result1 = applyFloydSteinbergDither(pixels, 5, 5);
    const result2 = applyFloydSteinbergDither(pixels, 5, 5);

    expect(result1).toEqual(result2);
  });
});

describe('quantizeToLevels', () => {
  it('maps to {0, 255} for 2 levels', () => {
    expect(quantizeToLevels(0, 2)).toBe(0);
    expect(quantizeToLevels(100, 2)).toBe(0); // < 127.5 -> 0
    expect(quantizeToLevels(200, 2)).toBe(255);
    expect(quantizeToLevels(255, 2)).toBe(255);
  });

  it('maps to {0, 85, 170, 255} for 4 levels', () => {
    expect(quantizeToLevels(0, 4)).toBe(0);
    expect(quantizeToLevels(85, 4)).toBe(85);
    expect(quantizeToLevels(170, 4)).toBe(170);
    expect(quantizeToLevels(255, 4)).toBe(255);
    // Values snap to the nearest level
    expect(quantizeToLevels(40, 4)).toBe(0);
    expect(quantizeToLevels(43, 4)).toBe(85);
    expect(quantizeToLevels(210, 4)).toBe(170);
    expect(quantizeToLevels(215, 4)).toBe(255);
  });

  it('clamps out-of-range values (from error diffusion)', () => {
    expect(quantizeToLevels(-50, 4)).toBe(0);
    expect(quantizeToLevels(400, 4)).toBe(255);
  });
});

describe('applyGrayscale4', () => {
  it('outputs only the four palette values', () => {
    // 16x1 gradient from 0 to 255
    const pixels = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      pixels[i] = Math.round((i / 15) * 255);
    }

    const result = applyGrayscale4(pixels, 16, 1);

    for (let i = 0; i < 16; i++) {
      expect(GRAYSCALE4_LEVELS).toContain(result[i]);
    }
  });

  it('snaps each pixel to its nearest of 4 levels', () => {
    const pixels = Buffer.from([0, 85, 170, 255]);
    const result = applyGrayscale4(pixels, 4, 1);

    expect(result[0]).toBe(0);
    expect(result[1]).toBe(85);
    expect(result[2]).toBe(170);
    expect(result[3]).toBe(255);
  });

  it('all-white input produces all-white output', () => {
    const pixels = Buffer.alloc(9, 255);
    const result = applyGrayscale4(pixels, 3, 3);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(255);
    }
  });

  it('all-black input produces all-black output', () => {
    const pixels = Buffer.alloc(9, 0);
    const result = applyGrayscale4(pixels, 3, 3);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(0);
    }
  });

  it('does not mutate the input buffer', () => {
    const pixels = Buffer.from([64, 192]);
    const copy = Buffer.from(pixels);
    applyGrayscale4(pixels, 2, 1);

    expect(pixels).toEqual(copy);
  });
});

describe('applyFloydSteinbergDither (4-level)', () => {
  it('outputs only the four palette values', () => {
    const pixels = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) {
      pixels[i] = Math.round((i / 15) * 255);
    }

    const result = applyFloydSteinbergDither(pixels, 4, 4, 4);

    for (let i = 0; i < 16; i++) {
      expect(GRAYSCALE4_LEVELS).toContain(result[i]);
    }
  });

  it('all-white input produces all-white output', () => {
    const pixels = Buffer.alloc(9, 255);
    const result = applyFloydSteinbergDither(pixels, 3, 3, 4);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(255);
    }
  });

  it('all-black input produces all-black output', () => {
    const pixels = Buffer.alloc(9, 0);
    const result = applyFloydSteinbergDither(pixels, 3, 3, 4);

    for (let i = 0; i < 9; i++) {
      expect(result[i]).toBe(0);
    }
  });

  it('preserves approximate average brightness on a uniform mid gray', () => {
    // A 12x12 block of 170 should average close to 170 after 4-level dithering.
    const size = 12;
    const pixels = Buffer.alloc(size * size, 170);
    const result = applyFloydSteinbergDither(pixels, size, size, 4);

    let sum = 0;
    for (let i = 0; i < size * size; i++) {
      sum += result[i]!;
    }
    const avg = sum / (size * size);
    expect(avg).toBeGreaterThan(150);
    expect(avg).toBeLessThan(190);
  });

  it('produces finer tonal range than 2-level dither on a gradient', () => {
    const pixels = Buffer.alloc(64);
    for (let i = 0; i < 64; i++) {
      pixels[i] = Math.round((i / 63) * 255);
    }

    const twoLevel = applyFloydSteinbergDither(pixels, 8, 8, 2);
    const fourLevel = applyFloydSteinbergDither(pixels, 8, 8, 4);

    const distinct = (buf: Buffer) => new Set(buf).size;
    // 4-level output can use up to 4 distinct values vs 2 for the 1-bit case.
    expect(distinct(fourLevel)).toBeGreaterThan(distinct(twoLevel));
  });

  it('is deterministic for the same input', () => {
    const pixels = Buffer.alloc(25);
    for (let i = 0; i < 25; i++) {
      pixels[i] = (i * 11) % 256;
    }

    const result1 = applyFloydSteinbergDither(pixels, 5, 5, 4);
    const result2 = applyFloydSteinbergDither(pixels, 5, 5, 4);

    expect(result1).toEqual(result2);
  });

  it('does not mutate the input buffer', () => {
    const pixels = Buffer.from([64, 128, 192, 64, 128, 192, 64, 128, 192]);
    const copy = Buffer.from(pixels);
    applyFloydSteinbergDither(pixels, 3, 3, 4);

    expect(pixels).toEqual(copy);
  });
});

describe('normalizeConversionMode', () => {
  it('returns known modes unchanged', () => {
    for (const mode of CONVERSION_MODES) {
      expect(normalizeConversionMode(mode)).toBe(mode);
    }
  });

  it('falls back to dither for unknown/missing values', () => {
    expect(normalizeConversionMode(undefined)).toBe('dither');
    expect(normalizeConversionMode(null)).toBe('dither');
    expect(normalizeConversionMode('bogus')).toBe('dither');
    expect(normalizeConversionMode(42)).toBe('dither');
  });

  it('honors a custom fallback', () => {
    expect(normalizeConversionMode('bogus', 'none')).toBe('none');
    expect(normalizeConversionMode(undefined, 'threshold')).toBe('threshold');
  });

  it('includes none as a valid mode', () => {
    expect(CONVERSION_MODES).toContain('none');
    expect(normalizeConversionMode('none')).toBe('none');
  });
});

describe('applyConversionToPng', () => {
  /** Builds a small RGB gradient PNG for use as a conversion input. */
  async function gradientPng(width = 16, height = 16): Promise<Buffer> {
    const channels = 3;
    const raw = Buffer.alloc(width * height * channels);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = Math.round((x / (width - 1)) * 255);
        const idx = (y * width + x) * channels;
        raw[idx] = v;
        raw[idx + 1] = v;
        raw[idx + 2] = v;
      }
    }
    return sharp(raw, { raw: { width, height, channels } }).png().toBuffer();
  }

  /** Decodes a PNG to a single-channel grayscale raw pixel buffer. */
  async function toGrayValues(png: Buffer): Promise<number[]> {
    const { data } = await sharp(png).grayscale().raw().toBuffer({ resolveWithObject: true });
    return Array.from(data);
  }

  it("'none' returns the original PNG buffer unchanged", async () => {
    const png = await gradientPng();
    const result = await applyConversionToPng(png, 'none');
    expect(result).toBe(png);
  });

  it("'threshold' produces only 0 or 255 values", async () => {
    const png = await gradientPng();
    const result = await applyConversionToPng(png, 'threshold', 128);
    const values = await toGrayValues(result);
    for (const v of values) {
      expect(v === 0 || v === 255).toBe(true);
    }
  });

  it("'dither' produces only 0 or 255 values", async () => {
    const png = await gradientPng();
    const result = await applyConversionToPng(png, 'dither');
    const values = await toGrayValues(result);
    for (const v of values) {
      expect(v === 0 || v === 255).toBe(true);
    }
  });

  it("'grayscale4' produces only the four palette values", async () => {
    const png = await gradientPng();
    const result = await applyConversionToPng(png, 'grayscale4');
    const values = await toGrayValues(result);
    for (const v of values) {
      expect(GRAYSCALE4_LEVELS).toContain(v);
    }
  });

  it("'dither4' produces only the four palette values", async () => {
    const png = await gradientPng();
    const result = await applyConversionToPng(png, 'dither4');
    const values = await toGrayValues(result);
    for (const v of values) {
      expect(GRAYSCALE4_LEVELS).toContain(v);
    }
  });

  it('preserves image dimensions when quantizing', async () => {
    const png = await gradientPng(20, 12);
    const result = await applyConversionToPng(png, 'dither4');
    const meta = await sharp(result).metadata();
    expect(meta.width).toBe(20);
    expect(meta.height).toBe(12);
  });

  it("quantizing modes reduce the distinct-value count vs 'none'", async () => {
    const png = await gradientPng();
    const original = new Set(await toGrayValues(png)).size;
    const quantized = new Set(await toGrayValues(await applyConversionToPng(png, 'grayscale4'))).size;
    expect(quantized).toBeLessThanOrEqual(4);
    expect(quantized).toBeLessThan(original);
  });
});

// ---------------------------------------------------------------------------
// Property-based tests (fast-check) for the new device-profile conversions:
// the 7-color ACeP palette (palette7) and the 16-level grayscale (grayscale16 /
// dither16). These assert the universal quantization invariant — every output
// pixel is drawn from the mode's target palette — across randomly generated
// buffers of random dimensions.
// ---------------------------------------------------------------------------

/**
 * A set of "R,G,B" strings for the ACeP palette, for O(1) membership checks of
 * an output pixel triple against the 7 valid colors.
 */
const ACEP_KEYS = new Set(ACEP_PALETTE.map(([r, g, b]) => `${r},${g},${b}`));

describe('applyPalette7 — output pixels are always members of the ACeP palette (Property)', () => {
  /**
   * Property: for any RGB buffer of any dimensions, both the dithered and the
   * non-dithered outputs of applyPalette7 contain only pixels that are members
   * of the fixed 7-color ACeP palette (black, white, red, green, blue, yellow,
   * orange).
   *
   * Validates: Requirements 1.2.1, 1.2.2
   */
  it('every output pixel triple is one of the 7 palette colors (dithered and non-dithered)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 16 }),
        fc.integer({ min: 1, max: 16 }),
        fc.boolean(),
        (width, height, dither) => {
          const pixelCount = width * height;
          // Random RGB buffer: three bytes per pixel, each channel in [0, 255].
          const pixels = Buffer.alloc(pixelCount * 3);
          for (let i = 0; i < pixels.length; i++) {
            pixels[i] = Math.floor(Math.random() * 256);
          }

          const result = applyPalette7(pixels, width, height, dither);

          expect(result.length).toBe(pixelCount * 3);
          for (let i = 0; i < pixelCount; i++) {
            const base = i * 3;
            const key = `${result[base]},${result[base + 1]},${result[base + 2]}`;
            expect(ACEP_KEYS.has(key)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('handles arbitrary byte buffers generated by fast-check (non-dithered)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 1, max: 8 }),
        fc.uint8Array({ minLength: 0, maxLength: 8 * 8 * 3 }),
        (width, height, bytes) => {
          const pixelCount = width * height;
          const pixels = Buffer.alloc(pixelCount * 3);
          // Fill with the generated bytes (repeating if shorter than needed).
          for (let i = 0; i < pixels.length; i++) {
            pixels[i] = bytes.length > 0 ? bytes[i % bytes.length]! : 0;
          }

          const result = applyPalette7(pixels, width, height, false);

          for (let i = 0; i < pixelCount; i++) {
            const base = i * 3;
            const key = `${result[base]},${result[base + 1]},${result[base + 2]}`;
            expect(ACEP_KEYS.has(key)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('applyGrayscale16 / dither16 — output values are always in the 16 levels (Property)', () => {
  const LEVELS = new Set<number>(GRAYSCALE16_LEVELS);

  /**
   * Property: for any grayscale buffer of any dimensions, applyGrayscale16
   * produces only values drawn from GRAYSCALE16_LEVELS.
   *
   * Validates: Requirements 1.2.1, 1.2.4
   */
  it('applyGrayscale16 output bytes are all members of GRAYSCALE16_LEVELS', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.integer({ min: 1, max: 32 }),
        (width, height) => {
          const pixelCount = width * height;
          const pixels = Buffer.alloc(pixelCount);
          for (let i = 0; i < pixelCount; i++) {
            pixels[i] = Math.floor(Math.random() * 256);
          }

          const result = applyGrayscale16(pixels, width, height);

          expect(result.length).toBe(pixelCount);
          for (let i = 0; i < pixelCount; i++) {
            expect(LEVELS.has(result[i]!)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  /**
   * Property: dither16 (applyFloydSteinbergDither with levels=16) also produces
   * only values drawn from GRAYSCALE16_LEVELS, even though error diffusion can
   * push working values outside [0, 255] before quantization.
   *
   * Validates: Requirements 1.2.1, 1.2.4
   */
  it('applyFloydSteinbergDither(levels=16) output bytes are all members of GRAYSCALE16_LEVELS', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 32 }),
        fc.integer({ min: 1, max: 32 }),
        (width, height) => {
          const pixelCount = width * height;
          const pixels = Buffer.alloc(pixelCount);
          for (let i = 0; i < pixelCount; i++) {
            pixels[i] = Math.floor(Math.random() * 256);
          }

          const result = applyFloydSteinbergDither(pixels, width, height, 16);

          expect(result.length).toBe(pixelCount);
          for (let i = 0; i < pixelCount; i++) {
            expect(LEVELS.has(result[i]!)).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it('handles arbitrary byte buffers generated by fast-check for both grayscale16 and dither16', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 16 }),
        fc.integer({ min: 1, max: 16 }),
        fc.uint8Array({ minLength: 1, maxLength: 16 * 16 }),
        (width, height, bytes) => {
          const pixelCount = width * height;
          const pixels = Buffer.alloc(pixelCount);
          for (let i = 0; i < pixelCount; i++) {
            pixels[i] = bytes[i % bytes.length]!;
          }

          for (const result of [
            applyGrayscale16(pixels, width, height),
            applyFloydSteinbergDither(pixels, width, height, 16),
          ]) {
            for (let i = 0; i < pixelCount; i++) {
              expect(LEVELS.has(result[i]!)).toBe(true);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
