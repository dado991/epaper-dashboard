/**
 * Unit tests for the monochrome conversion functions: threshold and
 * Floyd-Steinberg dithering. Tests operate on known pixel fixtures
 * (small synthetic grayscale buffers) and assert the output is strictly
 * 1-bit (every pixel is either 0 or 255).
 */

import { describe, expect, it } from 'vitest';
import { applyThreshold, applyFloydSteinbergDither } from './conversion.js';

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
