import sharp from 'sharp';
import type { ConversionAlgorithm, ImageCheck, Profile } from './types.js';

/**
 * Most distinct gray levels / colors an image may contain after each
 * conversion. `null` means unconstrained (full color, or lossy encoding).
 */
const LEVEL_LIMIT: Record<ConversionAlgorithm, number | null> = {
  none: null,
  threshold: 2,
  dither: 2,
  grayscale4: 4,
  dither4: 4,
  grayscale16: 16,
  dither16: 16,
  palette7: 7,
};

/** Cap for the distinct-color count when no limit applies (we only need "more than one"). */
const UNCONSTRAINED_CAP = 64;

/** Counts distinct pixel values (gray bytes or RGB triplets), stopping once `cap` is exceeded. */
function countDistinct(data: Buffer, channels: number, cap: number): number {
  if (channels === 1) {
    const seen = new Uint8Array(256);
    let n = 0;
    for (const v of data) {
      if (!seen[v]) {
        seen[v] = 1;
        n++;
        if (n > cap) return n;
      }
    }
    return n;
  }
  const seen = new Set<number>();
  for (let i = 0; i + 2 < data.length; i += channels) {
    seen.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!);
    if (seen.size > cap) return seen.size;
  }
  return seen.size;
}

interface Decoded {
  width: number;
  height: number;
  channels: number;
  pixels: Buffer | null;
  note?: string;
}

/** Minimal BMP reader for the app's uncompressed bottom-up BMPs. */
function decodeBmp(buf: Buffer, problems: string[]): Decoded {
  if (buf.length < 54 || buf.toString('latin1', 0, 2) !== 'BM') {
    problems.push('not a BMP (bad signature)');
    return { width: 0, height: 0, channels: 3, pixels: null };
  }
  const offset = buf.readUInt32LE(10);
  const width = buf.readInt32LE(18);
  const height = Math.abs(buf.readInt32LE(22));
  const bpp = buf.readUInt16LE(28);
  if (bpp !== 24) {
    return { width, height, channels: 3, pixels: null, note: `BMP ${bpp}-bit` };
  }
  const stride = (width * 3 + 3) & ~3;
  if (buf.length < offset + stride * height) {
    problems.push(`BMP too short: ${buf.length} bytes for ${width}x${height}`);
    return { width, height, channels: 3, pixels: null };
  }
  // Drop the row padding; the channel order (BGR) does not matter for counting.
  const out = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    buf.copy(out, y * width * 3, offset + y * stride, offset + y * stride + width * 3);
  }
  return { width, height, channels: 3, pixels: out, note: 'BMP 24-bit' };
}

/**
 * Checks that an image the app served matches the device profile it was served
 * to: encoding and signature, exact dimensions, no more gray levels or colors
 * than the conversion allows, and not a flat single-color image.
 */
export async function validateImage(buf: Buffer, profile: Profile): Promise<ImageCheck> {
  const problems: string[] = [];
  const { width: w, height: h, imageFormat: format, conversionAlgorithm: algo } = profile;
  let dec: Decoded = { width: 0, height: 0, channels: 3, pixels: null };

  try {
    if (format === 'png' || format === 'jpeg') {
      const sig = format === 'png' ? [0x89, 0x50, 0x4e, 0x47] : [0xff, 0xd8, 0xff];
      if (!sig.every((b, i) => buf[i] === b)) problems.push(`not a ${format.toUpperCase()}`);
      const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
      dec = { width: info.width, height: info.height, channels: info.channels, pixels: data };
    } else if (format === 'bmp') {
      dec = decodeBmp(buf, problems);
    } else {
      // raw: headerless 3-channel RGB (documented in pipeline.ts)
      if (buf.length !== w * h * 3) {
        problems.push(`raw size ${buf.length} is not ${w}x${h}x3 = ${w * h * 3}`);
      }
      dec = { width: w, height: h, channels: 3, pixels: buf };
    }
  } catch (err) {
    problems.push(`could not decode: ${String(err).slice(0, 100)}`);
  }

  if (dec.width !== 0 && (dec.width !== w || dec.height !== h)) {
    problems.push(`size ${dec.width}x${dec.height}, expected ${w}x${h}`);
  }

  let levels: number | undefined;
  if (dec.pixels) {
    // JPEG is lossy, so a level limit would not hold; only flatness is checked.
    const limit = format === 'jpeg' ? null : LEVEL_LIMIT[algo];
    const cap = limit ?? UNCONSTRAINED_CAP;
    levels = countDistinct(dec.pixels, dec.channels, cap);
    if (limit !== null && levels > limit) {
      problems.push(`${algo} allows at most ${limit} levels/colors, found ${levels}+`);
    }
    if (levels < 2) problems.push('flat single-color image');
  }

  return {
    ok: problems.length === 0,
    problems,
    summary: `${format} ${dec.width || '?'}x${dec.height || '?'}${dec.note ? ` ${dec.note}` : ''}, ${levels ?? '?'}${levels !== undefined && levels > (LEVEL_LIMIT[algo] ?? UNCONSTRAINED_CAP) ? '+' : ''} levels`,
    levels: levels ?? 0,
  };
}
