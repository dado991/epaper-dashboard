import { describe, it, expect } from 'vitest';
import {
  sensibleComboWarning,
  SCREEN_TYPE_PRESETS,
  COLOR_MODEL_OPTIONS,
  CONVERSION_ALGORITHM_OPTIONS,
  type ColorModel,
  type ConversionAlgorithm,
  IMAGE_FORMAT_OPTIONS,
  imageFormatHint,
} from './deviceProfile';

/**
 * Unit tests for the sensible-combo warning table (Task 7.2).
 *
 * `sensibleComboWarning(colorModel, conversionAlgorithm)` is advisory only
 * (Requirements 1.10 / 1.8.4): it returns null when the pairing is sensible and
 * a human-readable string otherwise. It never blocks a selection.
 *
 * The authoritative sensible pairing table:
 *   '1bit-mono'  → threshold | dither
 *   'gray-4'     → grayscale4 | dither4
 *   'gray-16'    → grayscale16 | dither16
 *   '7-color'    → palette7
 *   'full-color' → none
 */

const SENSIBLE_PAIRS: Record<ColorModel, ConversionAlgorithm[]> = {
  '1bit-mono': ['threshold', 'dither'],
  'gray-4': ['grayscale4', 'dither4'],
  'gray-16': ['grayscale16', 'dither16'],
  '7-color': ['palette7'],
  'full-color': ['none'],
};

describe('sensibleComboWarning', () => {
  describe('sensible pairings return null', () => {
    for (const [colorModel, algorithms] of Object.entries(SENSIBLE_PAIRS) as [
      ColorModel,
      ConversionAlgorithm[],
    ][]) {
      for (const algorithm of algorithms) {
        it(`${colorModel} + ${algorithm} → no warning`, () => {
          expect(sensibleComboWarning(colorModel, algorithm)).toBeNull();
        });
      }
    }
  });

  describe('representative nonsensical pairings return a non-null string', () => {
    const nonsensical: [ColorModel, ConversionAlgorithm][] = [
      ['1bit-mono', 'palette7'],
      ['full-color', 'dither'],
      ['7-color', 'grayscale16'],
      ['gray-4', 'dither16'],
    ];

    for (const [colorModel, algorithm] of nonsensical) {
      it(`${colorModel} + ${algorithm} → warns`, () => {
        const warning = sensibleComboWarning(colorModel, algorithm);
        expect(warning).not.toBeNull();
        expect(typeof warning).toBe('string');
        expect((warning as string).length).toBeGreaterThan(0);
      });
    }
  });

  it('exhaustively covers all colorModel × conversionAlgorithm combinations (5 × 8 = 40)', () => {
    const colorModels = COLOR_MODEL_OPTIONS.map((o) => o.value);
    const algorithms = CONVERSION_ALGORITHM_OPTIONS.map((o) => o.value);

    expect(colorModels).toHaveLength(5);
    expect(algorithms).toHaveLength(8);

    let combinationCount = 0;
    for (const colorModel of colorModels) {
      for (const algorithm of algorithms) {
        combinationCount += 1;
        const isSensible = SENSIBLE_PAIRS[colorModel].includes(algorithm);
        const warning = sensibleComboWarning(colorModel, algorithm);

        if (isSensible) {
          expect(warning, `${colorModel} + ${algorithm} should be sensible`).toBeNull();
        } else {
          expect(warning, `${colorModel} + ${algorithm} should warn`).not.toBeNull();
          expect(typeof warning).toBe('string');
          expect((warning as string).length).toBeGreaterThan(0);
        }
      }
    }

    expect(combinationCount).toBe(40);
  });

  describe('SCREEN_TYPE_PRESETS invariant', () => {
    for (const [screenType, preset] of Object.entries(SCREEN_TYPE_PRESETS)) {
      it(`preset "${screenType}" (${preset.colorModel} + ${preset.conversionAlgorithm}) is sensible`, () => {
        expect(sensibleComboWarning(preset.colorModel, preset.conversionAlgorithm)).toBeNull();
      });
    }
  });
});

describe('image formats', () => {
  it('offers exactly the four standard formats', () => {
    expect(IMAGE_FORMAT_OPTIONS.map((o) => o.value)).toEqual(['png', 'jpeg', 'bmp24', 'bmp8']);
    expect(IMAGE_FORMAT_OPTIONS.map((o) => o.label)).toEqual([
      'PNG',
      'JPEG',
      'BMP 24-bit',
      'BMP 8-bit',
    ]);
  });

  it('hints, without blocking, when a format does not suit the panel', () => {
    expect(imageFormatHint('1bit-mono', 'jpeg')).toMatch(/lossy/);
    expect(imageFormatHint('full-color', 'bmp8')).toMatch(/256 colors/);
    expect(imageFormatHint('gray-16', 'bmp24')).toMatch(/8-bit/);
    expect(imageFormatHint('1bit-mono', 'png')).toBeNull();
    expect(imageFormatHint('full-color', 'jpeg')).toBeNull();
    expect(imageFormatHint('gray-4', 'bmp8')).toBeNull();
  });
});
