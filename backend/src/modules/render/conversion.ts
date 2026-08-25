/**
 * Monochrome conversion functions (Requirement 5.5, 11.3).
 *
 * Two conversion modes for e-paper displays:
 * - `threshold`: simple fixed cutoff (grayscale value >= threshold -> white, else black).
 * - `dither`: Floyd-Steinberg error-diffusion dithering (produces a 1-bit output
 *   that looks much better for images/gradients on e-paper).
 *
 * Both operate on single-channel grayscale pixel buffers.
 */

/**
 * The two supported monochrome conversion modes for a widget region.
 * Stored in the widget's config JSON as `conversionMode`.
 * Defaults to 'threshold' if unspecified.
 */
export type ConversionMode = 'threshold' | 'dither';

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
 * Applies Floyd-Steinberg error-diffusion dithering to a grayscale pixel buffer.
 * Produces a 1-bit output (each pixel either 0 or 255) that preserves perceived
 * brightness through spatial distribution of quantization error.
 *
 * Error distribution pattern (for pixel at position *):
 *        *   7/16
 *  3/16 5/16 1/16
 *
 * @param pixels - Raw grayscale pixel data (one byte per pixel), row-major.
 * @param width - Width in pixels.
 * @param height - Height in pixels.
 * @returns A new Buffer where every pixel is either 0 or 255.
 */
export function applyFloydSteinbergDither(
  pixels: Buffer,
  width: number,
  height: number,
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
      // Quantize to nearest 0 or 255
      const newPixel = oldPixel >= 128 ? 255 : 0;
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
