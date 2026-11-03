/**
 * Unit tests for the `static_image` provider's data policy and fetch behaviour
 * (Requirement 4.7).
 *
 * - UPLOAD mode (`static`): fetch is pure — it passes the stored path through,
 *   makes no network call, and returns no content hash.
 * - URL mode (`remote`): fetch re-downloads the image via the DB handle +
 *   widget id carried on the ProviderContext, and returns a content hash of the
 *   stored bytes so the render fingerprint changes when the image content does.
 *   Without a DB handle (e.g. a preview-time call) it degrades to a
 *   network-free pass-through.
 *
 * The end-to-end wiring (the widgets fetch step populating `ctx.db`/`ctx.widgetId`
 * and persisting the returned data) is exercised through `fetchWidgetNow`.
 */

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createTestDb } from '../../../db/testHelpers.js';
import type { DbClient } from '../../../db/client.js';
import * as schema from '../../../db/schema.js';
import type { ProviderContext } from './types.js';
import { staticImageProvider, type StaticImageConfig } from './staticImage.js';
import { fetchWidgetNow } from '../fetchService.js';

const BASE_CTX: ProviderContext = {
  timezone: 'UTC',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return sharp({ create: { width: 1, height: 1, channels: 3, background: { r, g, b } } })
    .png()
    .toBuffer();
}

describe('static_image provider policy', () => {
  it('is static in upload mode and remote in url mode', () => {
    expect(staticImageProvider.resolveDataPolicy?.({ imageSourceMode: 'upload' })).toBe('static');
    expect(staticImageProvider.resolveDataPolicy?.({})).toBe('static');
    expect(
      staticImageProvider.resolveDataPolicy?.({
        imageSourceMode: 'url',
        sourceUrl: 'http://x/y.png',
      }),
    ).toBe('remote');
  });
});

describe('static_image provider fetch (Req 4.7)', () => {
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

  it('upload mode: passes the stored path through with no network call and no hash', async () => {
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);

    const config: StaticImageConfig = {
      imageSourceMode: 'upload',
      src: 'data/widget-images/5.png',
      alt: 'uploaded',
    };
    const data = await staticImageProvider.fetch(config, BASE_CTX);

    expect(data).toEqual({ src: '/static/widget-images/5.png', alt: 'uploaded' });
    expect(data.contentHash).toBeUndefined();
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('url mode with db + widgetId: re-downloads and returns a servable src + content hash', async () => {
    const png = await makePng(12, 34, 56);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );

    const [row] = await db
      .insert(schema.widgets)
      .values({
        name: 'URL image',
        type: 'static_image',
        config: JSON.stringify({
          imageSourceMode: 'url',
          sourceUrl: 'http://x/a.png',
          alt: 'remote',
        }),
        minFetchIntervalSeconds: 900,
      })
      .returning();
    const widgetId = row!.id;

    const config: StaticImageConfig = {
      imageSourceMode: 'url',
      sourceUrl: 'http://x/a.png',
      alt: 'remote',
    };
    const data = await staticImageProvider.fetch(config, { ...BASE_CTX, db, widgetId });

    expect(data.alt).toBe('remote');
    expect(data.contentHash).toBe(createHash('sha256').update(png).digest('hex'));
    // src is the servable form of the stored path.
    expect(data.src).toMatch(/^\/static\/widget-images\/\d+\.png$/);
  });

  it('url mode without a db handle: falls back to a network-free pass-through', async () => {
    const globalFetch = vi.fn();
    vi.stubGlobal('fetch', globalFetch);

    const config: StaticImageConfig = {
      imageSourceMode: 'url',
      sourceUrl: 'http://x/b.png',
      src: 'data/widget-images/9.png',
      alt: 'cached',
    };
    const data = await staticImageProvider.fetch(config, BASE_CTX);

    expect(globalFetch).not.toHaveBeenCalled();
    expect(data).toEqual({ src: '/static/widget-images/9.png', alt: 'cached' });
    expect(data.contentHash).toBeUndefined();
  });

  it('through fetchWidgetNow: persists lastDataJson including the content hash', async () => {
    const png = await makePng(99, 1, 2);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      ),
    );

    const [row] = await db
      .insert(schema.widgets)
      .values({
        name: 'URL image',
        type: 'static_image',
        config: JSON.stringify({ imageSourceMode: 'url', sourceUrl: 'http://x/c.png', alt: 'r' }),
        minFetchIntervalSeconds: 900,
      })
      .returning();

    const outcome = await fetchWidgetNow(db, row!, BASE_CTX);
    expect(outcome.status).toBe('ok');

    const updated = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, row!.id) });
    expect(updated!.lastFetchStatus).toBe('ok');
    expect(updated!.lastSuccessAt).not.toBeNull();

    const stored = JSON.parse(updated!.lastDataJson!) as {
      src: string;
      alt: string;
      contentHash?: string;
    };
    expect(stored.contentHash).toBe(createHash('sha256').update(png).digest('hex'));
    expect(stored.alt).toBe('r');
    expect(stored.src).toMatch(/^\/static\/widget-images\/\d+\.png$/);
  });
});
