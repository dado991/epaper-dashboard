import { existsSync, mkdirSync } from 'node:fs';
import { copyFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Filesystem directory for both uploaded and URL-downloaded widget images.
 * Uses the WIDGET_IMAGE_DIR env var if set (for Docker deployments where
 * a persistent volume is mounted at a known path), otherwise falls back to
 * `data/widget-images` relative to the working directory.
 */
/** Resolved per call so the directory can be overridden after import (tests). */
function imageDir(): string {
  return path.resolve(process.env.WIDGET_IMAGE_DIR || 'data/widget-images');
}

/**
 * Maps accepted MIME types to file extensions.
 */
const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * Derives the full filesystem path for a widget image.
 */
export function getImagePath(widgetId: number, ext: string): string {
  return path.join(imageDir(), `${widgetId}.${ext}`);
}

/**
 * Stores an image buffer to disk for the given widget.
 *
 * - Ensures the image directory exists.
 * - Writes the file to `data/widget-images/<widgetId>.<ext>`.
 * - If `previousPath` is provided and differs from the new path, deletes the old file.
 * - Returns the new file path.
 */
export async function storeImage(
  widgetId: number,
  buffer: Buffer,
  mimeType: string,
  previousPath?: string,
): Promise<string> {
  const ext = MIME_TO_EXT[mimeType];
  if (!ext) {
    throw new Error(`Unsupported MIME type for storage: ${mimeType}`);
  }

  if (!existsSync(imageDir())) {
    mkdirSync(imageDir(), { recursive: true });
  }

  const newPath = getImagePath(widgetId, ext);
  await writeFile(newPath, buffer);

  // Clean up previous image if the path changed (e.g. format changed from png to jpg)
  if (previousPath && previousPath !== newPath) {
    await deleteImage(previousPath);
  }

  return newPath;
}

/**
 * Removes an image file from disk. Silently ignores ENOENT (file already gone).
 */
export async function deleteImage(imagePath: string): Promise<void> {
  try {
    await unlink(imagePath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Copies an existing widget image file to a new widget ID.
 * Derives the extension from the source path, writes the copy as
 * `<newWidgetId>.<ext>`, and returns the new file path.
 *
 * Returns `undefined` if the source file does not exist on disk.
 */
export async function copyImage(
  sourcePath: string,
  newWidgetId: number,
): Promise<string | undefined> {
  if (!existsSync(sourcePath)) return undefined;

  const ext = path.extname(sourcePath).slice(1); // e.g. 'png'
  if (!ext) return undefined;

  if (!existsSync(imageDir())) {
    mkdirSync(imageDir(), { recursive: true });
  }

  const newPath = getImagePath(newWidgetId, ext);
  await copyFile(sourcePath, newPath);
  return newPath;
}
