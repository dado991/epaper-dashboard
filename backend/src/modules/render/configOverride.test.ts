/**
 * Tests for the config-override behavior on GET /internal/widget-preview/:id.
 *
 * Validates Requirements 5.1, 5.2, 5.3:
 *  - 5.1: optional config override parameter accepted
 *  - 5.2: override → live-fetch using overridden config; no fallback to cached data on failure
 *  - 5.3: no override → existing behavior (stored config, fallback to cached data on failure)
 *
 * Property 11: Config override skips cached-data fallback
 */

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Mock the provider registry so we can control fetch() behavior per test. */
vi.mock('../widgets/providers/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../widgets/providers/index.js')>();
  return {
    ...original,
    getProvider: vi.fn(original.getProvider),
  };
});

import { getProvider } from '../widgets/providers/index.js';

const mockedGetProvider = vi.mocked(getProvider);

function setupInternalApp(): {
  app: FastifyInstance;
  db: DbClient;
  cleanup: () => void;
} {
  const { db, cleanup } = createTestDb();
  const app = buildApp({
    listener: 'internal',
    db,
    staticRoot: path.join(__dirname, '..', '..', '..', 'static'),
  });
  return { app, db, cleanup };
}

/**
 * Insert a static_text widget with stored config and cached data.
 */
async function seedWidget(
  db: DbClient,
  opts: {
    type?: string;
    config?: string;
    lastDataJson?: string | null;
    lastFetchStatus?: string;
  } = {},
) {
  const [widget] = await db
    .insert(schema.widgets)
    .values({
      name: 'Test Widget',
      type: opts.type ?? 'static_text',
      config: opts.config ?? JSON.stringify({ text: 'stored-text', fontSize: 16 }),
      lastDataJson:
        opts.lastDataJson !== undefined
          ? opts.lastDataJson
          : JSON.stringify({ text: 'cached-data-text' }),
      lastFetchStatus: opts.lastFetchStatus ?? 'ok',
    })
    .returning();

  return widget!;
}

describe('GET /internal/widget-preview/:id — config override', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    mockedGetProvider.mockRestore();
  });

  // ── Requirement 5.1, 5.2: override config is used for fetch and render ──

  it('uses the override config when the config query param is present', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const widget = await seedWidget(db, {
      config: JSON.stringify({ text: 'stored-text', fontSize: 16 }),
      lastDataJson: JSON.stringify({ text: 'cached-data-text' }),
    });

    const overrideConfig = { text: 'override-text', fontSize: 24 };

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
      query: { config: JSON.stringify(overrideConfig) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');

    const html = response.body;
    // The override config text should appear in the rendered HTML
    expect(html).toContain('override-text');
    // The stored config text should NOT appear
    expect(html).not.toContain('stored-text');
    // The cached data text should NOT appear (fresh fetch uses override config)
    expect(html).not.toContain('cached-data-text');
  });

  // ── Property 11 / Requirement 5.2: override + fetch failure → no fallback ──

  it('does NOT fall back to cached lastDataJson when config override is present and fetch fails', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const widget = await seedWidget(db, {
      config: JSON.stringify({ text: 'stored-text', fontSize: 16 }),
      lastDataJson: JSON.stringify({ text: 'cached-data-text' }),
    });

    // Mock the provider to throw on fetch
    const failingProvider = {
      type: 'static_text',
      fetch: vi.fn().mockRejectedValue(new Error('provider fetch failed')),
      render: vi.fn((_data: unknown, config: unknown) => {
        const c = config as { text?: string };
        const text = (_data as { text?: string })?.text ?? c?.text ?? '';
        return `<div>${text}</div>`;
      }),
    };
    mockedGetProvider.mockReturnValue(failingProvider as unknown as ReturnType<typeof getProvider>);

    const overrideConfig = { text: 'override-text', fontSize: 24 };

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
      query: { config: JSON.stringify(overrideConfig) },
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;

    // The cached data text should NOT appear — no fallback when override is present
    expect(html).not.toContain('cached-data-text');
    // The stored text should NOT appear either
    expect(html).not.toContain('stored-text');
    // The provider.fetch was called with the override config
    expect(failingProvider.fetch).toHaveBeenCalledOnce();
    expect(failingProvider.fetch).toHaveBeenCalledWith(
      overrideConfig,
      expect.objectContaining({ timezone: 'UTC', unitSystem: 'metric' }),
    );
    // render() was called with null data (fetch failed, no fallback)
    expect(failingProvider.render).toHaveBeenCalledWith(null, overrideConfig);
  });

  // ── Requirement 5.3: no override → existing behavior, falls back on failure ──
  //
  // The stale-fallback path only applies to REMOTE widgets with no override
  // (see Req 2.6 / routes.ts: `allowStaleFallback = dataSource === 'remote' &&
  // !hasOverride`). Classification is driven by the seeded widget's `type` via
  // the real provider registry, so this case uses a remote type (`weather`) so
  // the fallback branch is actually exercised. Static/computed widgets never
  // fall back (asserted separately below).

  it('falls back to cached lastDataJson for a remote widget when no config override is present and fetch fails', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const cachedData = { text: 'cached-data-text' };
    const widget = await seedWidget(db, {
      type: 'weather', // classifies as `remote` → stale fallback is allowed
      config: JSON.stringify({ provider: 'met', latitude: 0, longitude: 0 }),
      lastDataJson: JSON.stringify(cachedData),
    });

    // Mock the provider to throw on fetch. Its `type` matches the seeded widget
    // so the mock and the real-registry classification agree.
    const failingProvider = {
      type: 'weather',
      fetch: vi.fn().mockRejectedValue(new Error('provider fetch failed')),
      render: vi.fn((_data: unknown, _config: unknown) => {
        const text = (_data as { text?: string })?.text ?? '';
        return `<div>${text}</div>`;
      }),
    };
    mockedGetProvider.mockReturnValue(failingProvider as unknown as ReturnType<typeof getProvider>);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;

    // The cached data text SHOULD appear — fallback is used for a remote widget
    // when no override is present.
    expect(html).toContain('cached-data-text');
    // render() was called with the cached data (fallback) and the stored config.
    expect(failingProvider.render).toHaveBeenCalledWith(
      cachedData,
      expect.objectContaining({ provider: 'met' }),
    );
  });

  // ── Requirement 2.6: static widget NEVER falls back to stale lastDataJson ──
  //
  // Even with no override present and a fetch failure, a static (config-only)
  // widget must compute fresh and must NOT be masked with persisted data. The
  // provider is rendered with null data instead.

  it('does NOT fall back to cached lastDataJson for a static widget when fetch fails', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const widget = await seedWidget(db, {
      type: 'static_text', // classifies as `static` → no stale fallback
      config: JSON.stringify({ text: 'stored-text', fontSize: 16 }),
      lastDataJson: JSON.stringify({ text: 'cached-data-text' }),
    });

    const failingProvider = {
      type: 'static_text',
      fetch: vi.fn().mockRejectedValue(new Error('provider fetch failed')),
      render: vi.fn((_data: unknown, config: unknown) => {
        const c = config as { text?: string };
        const text = (_data as { text?: string })?.text ?? c?.text ?? '';
        return `<div>${text}</div>`;
      }),
    };
    mockedGetProvider.mockReturnValue(failingProvider as unknown as ReturnType<typeof getProvider>);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;

    // The cached data text must NOT appear — static widgets never fall back.
    expect(html).not.toContain('cached-data-text');
    // render() was called with null data (fetch failed, no fallback).
    expect(failingProvider.render).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ text: 'stored-text' }),
    );
  });

  // ── Requirement 5.3: no override → uses stored config normally ──

  it('uses the stored config when no config override is present', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const widget = await seedWidget(db, {
      type: 'static_text',
      config: JSON.stringify({ text: 'stored-text', fontSize: 16 }),
      lastDataJson: JSON.stringify({ text: 'stored-text' }),
    });

    // Use the real provider (restore mock)
    mockedGetProvider.mockRestore();

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;

    // The stored config text should appear in the rendered HTML
    expect(html).toContain('stored-text');
  });

  // ── static_image: system-managed `src` is preserved when override omits it ──

  it('preserves the stored `src` for static_image widgets when the override config omits it', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // Widget stored with a system-managed src (set by the upload handler)
    const widget = await seedWidget(db, {
      type: 'static_image',
      config: JSON.stringify({
        imageSourceMode: 'upload',
        objectFit: 'cover',
        objectPosition: 'center',
        src: '/data/widget-images/2.jpg',
      }),
      lastDataJson: JSON.stringify({ src: '/data/widget-images/2.jpg', alt: '' }),
    });

    // Use the real static_image provider
    mockedGetProvider.mockRestore();

    // The GUI form sends the editable config but NOT the system-managed src
    const overrideConfig = {
      imageSourceMode: 'upload',
      objectFit: 'cover',
      objectPosition: 'center',
    };

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
      query: { config: JSON.stringify(overrideConfig) },
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;

    // The preserved src should be rendered as an <img>, not the placeholder
    expect(html).toContain('/static/widget-images/2.jpg');
    expect(html).not.toContain('No image available');
  });

  it('does NOT override an explicit `src` provided in the override config for static_image widgets', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const widget = await seedWidget(db, {
      type: 'static_image',
      config: JSON.stringify({
        imageSourceMode: 'upload',
        src: '/data/widget-images/2.jpg',
      }),
      lastDataJson: JSON.stringify({ src: '/data/widget-images/2.jpg', alt: '' }),
    });

    mockedGetProvider.mockRestore();

    // Override explicitly supplies a different src — it must win
    const overrideConfig = {
      imageSourceMode: 'url',
      sourceUrl: 'https://example.com/other.png',
      src: 'https://example.com/other.png',
    };

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
      query: { config: JSON.stringify(overrideConfig) },
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;

    expect(html).toContain('https://example.com/other.png');
    expect(html).not.toContain('/static/widget-images/2.jpg');
  });

  // ── Requirement 5.1: invalid JSON in config → 400 ──

  it('returns 400 when the config query param is present but invalid JSON', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const widget = await seedWidget(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget.id}`,
      query: { config: 'not-valid-json{' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Invalid JSON in config query parameter' });
  });
});
