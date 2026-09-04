/**
 * Monochrome / grayscale quantization functions (Requirement 5.5, 11.3).
 *
 * Quantization modes for e-paper displays:
 * - `none`:       no quantization -> image passed through unchanged.
 * - `threshold`:  simple fixed cutoff -> 1-bit (2 levels: black/white).
 * - `dither`:     Floyd-Steinberg error-diffusion -> 1-bit (2 levels).
 * - `grayscale4`: nearest-level quantization -> 2-bit (4 gray levels).
 * - `dither4`:    Floyd-Steinberg error-diffusion -> 2-bit (4 gray levels).
 *
 * All quantizing modes operate on single-channel grayscale pixel buffers and
 * emit single-channel buffers whose values are drawn from the quantization
 * palette for the mode.
 */

import sharp from 'sharp';

/**
 * The supported quantization modes for a widget region.
 * Stored in the widget's config JSON as `conversionMode`.
 * Defaults to 'dither' if unspecified.
 *
 * `none` disables quantization entirely — the source image is left as-is.
 */
export type ConversionMode = 'none' | 'threshold' | 'dither' | 'grayscale4' | 'dither4';

/** All valid conversion modes, used for validation of untrusted config input. */
export const CONVERSION_MODES: readonly ConversionMode[] = [
  'none',
  'threshold',
  'dither',
  'grayscale4',
  'dither4',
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
