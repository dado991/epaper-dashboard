/**
 * Monochrome / grayscale quantization functions (Requirement 5.5, 11.3).
 *
 * Quantization modes for e-paper displays:
 * - `none`:       no quantization -> image passed through unchanged.
 * - `threshold`:  simple fixed cutoff -> 1-bit (2 levels: black/white).
 * - `dither`:     Floyd-Steinberg error-diffusion -> 1-bit (2 levels).
 * - `grayscale4`: nearest-level quantization -> 2-bit (4 gray levels).
 * - `dither4`:    Floyd-Steinberg error-diffusion -> 2-bit (4 gray levels).
 * - `grayscale16`: nearest-level quantization -> 4-bit (16 gray levels).
 * - `dither16`:   Floyd-Steinberg error-diffusion -> 4-bit (16 gray levels).
 * - `palette7`:   nearest-color quantization (with optional palette-aware
 *                 Floyd-Steinberg dithering) to the fixed 7-color ACeP palette.
 *
 * The grayscale/threshold modes operate on single-channel grayscale pixel
 * buffers and emit single-channel buffers whose values are drawn from the
 * quantization palette for the mode. `palette7` is the exception: it operates
 * on 3-channel (RGB) buffers and emits 3-channel buffers whose pixels are
 * members of the ACeP palette.
 */

import sharp from 'sharp';

/**
 * The supported quantization modes for a widget region.
 * Stored in the widget's config JSON as `conversionMode`.
 * Defaults to 'dither' if unspecified.
 *
 * `none` disables quantization entirely — the source image is left as-is.
 */
export type ConversionMode =
  | 'none'
  | 'threshold'
  | 'dither'
  | 'grayscale4'
  | 'dither4'
  | 'grayscale16'
  | 'dither16'
  | 'palette7';

/** All valid conversion modes, used for validation of untrusted config input. */
export const CONVERSION_MODES: readonly ConversionMode[] = [
  'none',
  'threshold',
  'dither',
  'grayscale4',
  'dither4',
  'grayscale16',
  'dither16',
  'palette7',
];

/**
 * Coerces an arbitrary (untrusted) config value into a valid ConversionMode,
 * falling back to `fallback` (default 'dither') when the value isn't recognized.
 */
export function normalizeConversionMode(
  value: unknown,
  fallback: ConversionMode = 'dither',
): ConversionMode {
  return CONVERSION_MODES.includes(value as ConversionMode)
    ? (value as ConversionMode)
    : fallback;
}

/**
 * The four evenly-spaced levels used for 4-level (2-bit) grayscale output.
 * Matches the palette expected by 4-grayscale e-paper panels.
 */
export const GRAYSCALE4_LEVELS = [0, 85, 170, 255] as const;

/**
 * The sixteen evenly-spaced levels used for 16-level (4-bit) grayscale output.
 * Each level is `round(i * 255 / 15)` for i in [0, 15], matching the palette
 * expected by 16-grayscale e-paper panels.
 */
export const GRAYSCALE16_LEVELS = [
  0, 17, 34, 51, 68, 85, 102, 119, 136, 153, 170, 187, 204, 221, 238, 255,
] as const;

/**
 * A single RGB color in the ACeP palette, expressed as a `[r, g, b]` triple
 * with each channel in [0, 255].
 */
export type RgbColor = readonly [number, number, number];

/**
 * The fixed seven-color ACeP palette used by `7-color` e-paper panels
 * (Requirement 1.2.2). Order is stable and used as the quantization target for
 * {@link applyPalette7} — every output pixel is one of these colors.
 */
export const ACEP_PALETTE: readonly RgbColor[] = [
  [0, 0, 0], // black
  [255, 255, 255], // white
  [255, 0, 0], // red
  [0, 255, 0], // green
  [0, 0, 255], // blue
  [255, 255, 0], // yellow
  [255, 128, 0], // orange
];

/**
 * Quantizes a single grayscale value to the nearest of `levels` evenly-spaced
 * output values spanning [0, 255].
 *
 * - `levels = 2` -> {0, 255}
 * - `levels = 4` -> {0, 85, 170, 255}
 *
 * @param value - Input value, may be outside [0, 255] due to error diffusion.
 * @param levels - Number of output levels (>= 2).
 * @returns The nearest palette value in [0, 255].
 */
export function quantizeToLevels(value: number, levels: number): number {
  const clamped = value < 0 ? 0 : value > 255 ? 255 : value;
  const step = 255 / (levels - 1);
  return Math.round(Math.round(clamped / step) * step);
}

/**
 * Applies a simple threshold to a grayscale pixel buffer.
 * Pixels >= cutoff become 255 (white), otherwise 0 (black).
 *
 * @param pixels - Raw grayscale pixel data (one byte per pixel), row-major.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @param cutoff - Threshold value [0, 255]. Default 128.
 * @returns A new Buffer where every pixel is either 0 or 255.
 */
export function applyThreshold(
  pixels: Buffer,
  width: number,
  height: number,
  cutoff = 128,
): Buffer {
  const output = Buffer.alloc(width * height);
  for (let i = 0; i < width * height; i++) {
    output[i] = pixels[i]! >= cutoff ? 255 : 0;
  }
  return output;
}

/**
 * Quantizes a grayscale pixel buffer to 4 evenly-spaced gray levels
 * ({0, 85, 170, 255}) by snapping each pixel to its nearest level.
 *
 * This is the 4-level analogue of {@link applyThreshold}: fast, no error
 * diffusion, so gradients may show visible banding.
 *
 * @param pixels - Raw grayscale pixel data (one byte per pixel), row-major.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @returns A new Buffer where every pixel is one of {0, 85, 170, 255}.
 */
export function applyGrayscale4(pixels: Buffer, width: number, height: number): Buffer {
  const output = Buffer.alloc(width * height);
  for (let i = 0; i < width * height; i++) {
    output[i] = quantizeToLevels(pixels[i]!, 4);
  }
  return output;
}

/**
 * Quantizes a grayscale pixel buffer to 16 evenly-spaced gray levels
 * ({@link GRAYSCALE16_LEVELS}) by snapping each pixel to its nearest level.
 *
 * This is the 16-level analogue of {@link applyGrayscale4}: fast, no error
 * diffusion, so gradients may show visible (if finer) banding.
 *
 * @param pixels - Raw grayscale pixel data (one byte per pixel), row-major.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @returns A new Buffer where every pixel is one of {@link GRAYSCALE16_LEVELS}.
 */
export function applyGrayscale16(pixels: Buffer, width: number, height: number): Buffer {
  const output = Buffer.alloc(width * height);
  for (let i = 0; i < width * height; i++) {
    output[i] = quantizeToLevels(pixels[i]!, 16);
  }
  return output;
}

/**
 * Applies Floyd-Steinberg error-diffusion dithering to a grayscale pixel buffer,
 * quantizing to `levels` evenly-spaced output levels. Preserves perceived
 * brightness through spatial distribution of quantization error.
 *
 * Error distribution pattern (for pixel at position *):
 *        *   7/16
 *  3/16 5/16 1/16
 *
 * @param pixels - Raw grayscale pixel data (one byte per pixel), row-major.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @param levels - Number of output levels (2 for 1-bit, 4 for 2-bit). Default 2.
 * @returns A new Buffer where every pixel is drawn from the level palette.
 */
export function applyFloydSteinbergDither(
  pixels: Buffer,
  width: number,
  height: number,
  levels = 2,
): Buffer {
  // Work on a floating-point copy so error accumulation is accurate.
  const work = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    work[i] = pixels[i]!;
  }

  const output = Buffer.alloc(width * height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const oldPixel = work[idx]!;
      // Quantize to the nearest of `levels` evenly-spaced values.
      const newPixel = quantizeToLevels(oldPixel, levels);
      output[idx] = newPixel;

      const error = oldPixel - newPixel;

      // Distribute error to neighboring pixels
      // Right: 7/16
      if (x + 1 < width) {
        work[idx + 1] = work[idx + 1]! + error * (7 / 16);
      }
      // Bottom-left: 3/16
      if (x - 1 >= 0 && y + 1 < height) {
        work[(y + 1) * width + (x - 1)] = work[(y + 1) * width + (x - 1)]! + error * (3 / 16);
      }
      // Bottom: 5/16
      if (y + 1 < height) {
        work[(y + 1) * width + x] = work[(y + 1) * width + x]! + error * (5 / 16);
      }
      // Bottom-right: 1/16
      if (x + 1 < width && y + 1 < height) {
        work[(y + 1) * width + (x + 1)] = work[(y + 1) * width + (x + 1)]! + error * (1 / 16);
      }
    }
  }

  return output;
}

/**
 * Finds the palette color nearest to a given RGB value using squared Euclidean
 * distance in RGB space (the square root is unnecessary for comparison and is
 * omitted for speed).
 *
 * @param r - Red channel, typically [0, 255] (may fall outside due to error
 *   diffusion; distance still resolves to the closest palette member).
 * @param g - Green channel.
 * @param b - Blue channel.
 * @param palette - Candidate colors to match against. Must be non-empty.
 * @returns The nearest palette color as an `[r, g, b]` triple.
 */
export function nearestPaletteColor(
  r: number,
  g: number,
  b: number,
  palette: readonly RgbColor[],
): RgbColor {
  let best = palette[0]!;
  let bestDistance = Infinity;
  for (const color of palette) {
    const dr = r - color[0];
    const dg = g - color[1];
    const db = b - color[2];
    const distance = dr * dr + dg * dg + db * db;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = color;
    }
  }
  return best;
}

/**
 * Quantizes a full-color RGB pixel buffer to the fixed 7-color ACeP palette
 * ({@link ACEP_PALETTE}), snapping each pixel to its nearest palette color
 * (Requirement 1.2.2).
 *
 * When `dither` is true, palette-aware Floyd-Steinberg error diffusion is
 * applied: quantization error is measured against the chosen palette color (not
 * against black/white) and diffused across the RGB channels to neighboring
 * pixels, preserving perceived color through spatial distribution.
 *
 * Error distribution pattern (for pixel at position *):
 *        *   7/16
 *  3/16 5/16 1/16
 *
 * Unlike the grayscale functions, this operates on 3-channel (RGB) buffers and
 * emits a 3-channel buffer of the same layout.
 *
 * @param pixels - Raw RGB pixel data (three bytes per pixel), row-major.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @param dither - When true, apply palette-aware Floyd-Steinberg dithering.
 *   Defaults to false (plain nearest-color quantization).
 * @returns A new 3-channel Buffer where every pixel is a member of the ACeP palette.
 */
export function applyPalette7(
  pixels: Buffer,
  width: number,
  height: number,
  dither = false,
): Buffer {
  const output = Buffer.alloc(width * height * 3);

  if (!dither) {
    for (let i = 0; i < width * height; i++) {
      const base = i * 3;
      const [r, g, b] = nearestPaletteColor(
        pixels[base]!,
        pixels[base + 1]!,
        pixels[base + 2]!,
        ACEP_PALETTE,
      );
      output[base] = r;
      output[base + 1] = g;
      output[base + 2] = b;
    }
    return output;
  }

  // Palette-aware Floyd-Steinberg: work on a float copy per channel so error
  // accumulation is accurate before snapping to the nearest palette color.
  const work = new Float32Array(width * height * 3);
  for (let i = 0; i < width * height * 3; i++) {
    work[i] = pixels[i]!;
  }

  // Diffuses the per-channel error to a neighbor at flat pixel index `idx`.
  const diffuse = (idx: number, er: number, eg: number, eb: number, factor: number) => {
    const base = idx * 3;
    work[base] = work[base]! + er * factor;
    work[base + 1] = work[base + 1]! + eg * factor;
    work[base + 2] = work[base + 2]! + eb * factor;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const base = idx * 3;
      const oldR = work[base]!;
      const oldG = work[base + 1]!;
      const oldB = work[base + 2]!;

      const [newR, newG, newB] = nearestPaletteColor(oldR, oldG, oldB, ACEP_PALETTE);
      output[base] = newR;
      output[base + 1] = newG;
      output[base + 2] = newB;

      // Error is measured against the selected palette color, per channel.
      const errR = oldR - newR;
      const errG = oldG - newG;
      const errB = oldB - newB;

      // Right: 7/16
      if (x + 1 < width) {
        diffuse(idx + 1, errR, errG, errB, 7 / 16);
      }
      // Bottom-left: 3/16
      if (x - 1 >= 0 && y + 1 < height) {
        diffuse((y + 1) * width + (x - 1), errR, errG, errB, 3 / 16);
      }
      // Bottom: 5/16
      if (y + 1 < height) {
        diffuse((y + 1) * width + x, errR, errG, errB, 5 / 16);
      }
      // Bottom-right: 1/16
      if (x + 1 < width && y + 1 < height) {
        diffuse((y + 1) * width + (x + 1), errR, errG, errB, 1 / 16);
      }
    }
  }

  return output;
}

/**
 * Applies a conversion mode to a full PNG image and returns a new PNG buffer.
 *
 * This is the whole-image analogue of the per-slot conversion performed by the
 * dashboard render pipeline ({@link applyConversionPipeline}). It is used to make
 * widget previews reflect the same quantization the widget will receive on the
 * e-paper panel, so what you see in the preview matches the device output.
 *
 * Behavior per mode:
 * - `none`:       returns the original PNG unchanged (full grayscale/color).
 * - `threshold`:  grayscale, then fixed-cutoff 1-bit.
 * - `dither`:     grayscale, then Floyd-Steinberg 2-level.
 * - `grayscale4`: grayscale, then nearest 4-level.
 * - `dither4`:    grayscale, then Floyd-Steinberg 4-level.
 * - `grayscale16`: grayscale, then nearest 16-level.
 * - `dither16`:   grayscale, then Floyd-Steinberg 16-level.
 * - `palette7`:   full-color RGB, then nearest-color to the ACeP palette
 *                 (with palette-aware Floyd-Steinberg dithering).
 *
 * @param png - The source PNG image buffer.
 * @param mode - The conversion mode to apply.
 * @param thresholdValue - Cutoff used only when mode is 'threshold'. Defaults to 128.
 * @returns A new PNG buffer with the conversion applied (or the original for 'none').
 */
export async function applyConversionToPng(
  png: Buffer,
  mode: ConversionMode,
  thresholdValue = 128,
): Promise<Buffer> {
  // 'none' → no quantization, pass the image through untouched.
  if (mode === 'none') {
    return png;
  }

  // `palette7` is color-based: decode to a 3-channel RGB raw buffer, quantize
  // to the ACeP palette, and re-encode as an RGB PNG.
  if (mode === 'palette7') {
    const { data, info } = await sharp(png)
      .removeAlpha()
      .toColorspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });

    const rgb = applyPalette7(Buffer.from(data), info.width, info.height, true);

    return sharp(rgb, { raw: { width: info.width, height: info.height, channels: 3 } })
      .png()
      .toBuffer();
  }

  // Decode to a single-channel grayscale raw pixel buffer.
  const { data, info } = await sharp(png)
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;
  const pixels = Buffer.from(data);

  let converted: Buffer;
  switch (mode) {
    case 'dither':
      converted = applyFloydSteinbergDither(pixels, width, height, 2);
      break;
    case 'grayscale4':
      converted = applyGrayscale4(pixels, width, height);
      break;
    case 'dither4':
      converted = applyFloydSteinbergDither(pixels, width, height, 4);
      break;
    case 'grayscale16':
      converted = applyGrayscale16(pixels, width, height);
      break;
    case 'dither16':
      converted = applyFloydSteinbergDither(pixels, width, height, 16);
      break;
    case 'threshold':
    default:
      converted = applyThreshold(pixels, width, height, thresholdValue);
      break;
  }

  // Re-encode the single-channel result as a grayscale PNG.
  return sharp(converted, { raw: { width, height, channels: 1 } })
    .png()
    .toBuffer();
}
