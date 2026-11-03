/**
 * Unit tests for the core url-mode `static_image` download step
 * (`imageDownload.ts`) — Requirement 4.7.
 *
 * `downloadAndStoreImage` downloads, validates and stores the remote image,
 * updates `config.src`, and returns `{ src, contentHash }` where `contentHash`
 * is a sha256 of the stored bytes. It performs NO fetch-status bookkeeping.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { downloadAndStoreImage, hashImageBytes } from './imageDownload.js';

/** Builds a solid-colour 1×1 PNG so each colour yields distinct bytes. */
async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({
    create: { width: 1, height: 1, channels: 3, background: { r, g, b } },
  })
    .png()
    .toBuffer();
}

/** Inserts a url-mode static_image widget and returns its id. */
async function seedUrlWidget(db: DbClient, sourceUrl: string): Promise<number> {
  const [row] = await db
    .insert(schema.widgets)
    .values({
      name: 'URL image',
      type: 'static_image',
      config: JSON.stringify({ imageSourceMode: 'url', sourceUrl, alt: 'pic' }),
      minFetchIntervalSeconds: 900,
    })
    .returning();
  return row!.id;
}

describe('downloadAndStoreImage (Req 4.7)', () => {
  let db: DbClient;
  let cleanup: () => void;
  let imageDir: string;
  let prevImageDir: string | undefined;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
    imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-img-'));
    prevImageDir = process.env.WIDGET_IMAGE_DIR;
    process.env.WIDGET_IMAGE_DIR = imageDir;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (prevImageDir === undefined) delete process.env.WIDGET_IMAGE_DIR;
    else process.env.WIDGET_IMAGE_DIR = prevImageDir;
    rmSync(imageDir, { recursive: true, force: true });
    cleanup();
  });

  it('downloads, stores and returns a sha256 hash of the stored bytes', async () => {
    const png = await makePng(10, 20, 30);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );

    const widgetId = await seedUrlWidget(db, 'http://example.com/a.png');
    const result = await downloadAndStoreImage(db, widgetId, 'http://example.com/a.png');

    // Hash matches a sha256 of exactly the downloaded bytes.
    const expectedHash = createHash('sha256').update(png).digest('hex');
    expect(result.contentHash).toBe(expectedHash);
    expect(result.contentHash).toMatch(/^[0-9a-f]{64}$/);

    // The stored file on disk equals the downloaded bytes.
    const storedBytes = readFileSync(result.src);
    expect(Buffer.compare(storedBytes, png)).toBe(0);
  });

  it("updates the widget's config.src to the stored path and leaves fetch status untouched", async () => {
    const png = await makePng(1, 2, 3);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );

    const widgetId = await seedUrlWidget(db, 'http://example.com/b.png');
    const { src } = await downloadAndStoreImage(db, widgetId, 'http://example.com/b.png');

    const row = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, widgetId) });
    const cfg = JSON.parse(row!.config) as Record<string, unknown>;
    expect(cfg.src).toBe(src);

    // No bookkeeping is written by the core function — that is the caller's job.
    expect(row!.lastDataJson).toBeNull();
    expect(row!.lastFetchStatus).toBeNull();
    expect(row!.lastSuccessAt).toBeNull();
    expect(row!.lastFetchedAt).toBeNull();
  });

  it('produces a different hash when the remote image content changes', async () => {
    const first = await makePng(0, 0, 0);
    const second = await makePng(255, 255, 255);
    const widgetId = await seedUrlWidget(db, 'http://example.com/c.png');

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(first, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );
    const r1 = await downloadAndStoreImage(db, widgetId, 'http://example.com/c.png');

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(second, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );
    const r2 = await downloadAndStoreImage(db, widgetId, 'http://example.com/c.png');

    expect(r2.contentHash).not.toBe(r1.contentHash);
  });

  it('throws on a non-OK HTTP response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404, statusText: 'Not Found' })),
    );
    const widgetId = await seedUrlWidget(db, 'http://example.com/missing.png');
    await expect(
      downloadAndStoreImage(db, widgetId, 'http://example.com/missing.png'),
    ).rejects.toThrow(/HTTP 404/);
  });

  it('throws when the downloaded bytes are not a valid image', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(Buffer.from('not an image'), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          }),
      ),
    );
    const widgetId = await seedUrlWidget(db, 'http://example.com/bad.png');
    await expect(
      downloadAndStoreImage(db, widgetId, 'http://example.com/bad.png'),
    ).rejects.toThrow();
  });

  it('hashImageBytes is a stable sha256 hex digest', async () => {
    const png = await makePng(7, 7, 7);
    expect(hashImageBytes(png)).toBe(createHash('sha256').update(png).digest('hex'));
  });
});
