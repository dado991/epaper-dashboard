import sharp from 'sharp';

export const ACCEPTED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
] as const;

export type AcceptedMimeType = (typeof ACCEPTED_MIME_TYPES)[number];

/** Maximum allowed image size: 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const FORMAT_TO_MIME: Record<string, AcceptedMimeType> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

/**
 * Detects the image MIME type from magic bytes using sharp.
 * Returns `null` if the format is unrecognized or not in the accepted list.
 */
export async function detectImageType(buffer: Buffer): Promise<string | null> {
  const metadata = await sharp(buffer).metadata();
  return metadata.format ? (FORMAT_TO_MIME[metadata.format] ?? null) : null;
}

/**
 * Validates an image buffer for size and type.
 * Returns the detected MIME type string on success.
 * Throws with a descriptive message on failure.
 */
export async function validateImage(buffer: Buffer): Promise<string> {
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image exceeds maximum size of ${MAX_IMAGE_BYTES / (1024 * 1024)} MB`,
    );
  }

  const mimeType = await detectImageType(buffer);

  if (!mimeType) {
    throw new Error(
      `Unsupported image type. Accepted types: ${ACCEPTED_MIME_TYPES.join(', ')}`,
    );
  }

  return mimeType;
}
