import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import { buildRenderSnapshot, registerSnapshot } from './renderSnapshot.js';

const CTX: ProviderContext = {
  timezone: 'UTC',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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
 * Inserts a sample device whose resolution sizes the rendered document.
 * Resolution/orientation/color model now live on the device (Req 1.9).
 */
async function seedDevice(
  db: DbClient,
  overrides: Partial<typeof schema.devices.$inferInsert> = {},
) {
  const [device] = await db
    .insert(schema.devices)
    .values({
      name: 'Test Device',
      deviceTokenHash: `hash-${Math.random().toString(36).slice(2)}`,
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      ...overrides,
    })
    .returning();
  return device!;
}

/**
 * Resolves the id of a seeded Built_In_Layout by its `builtinKey` (equal to the
 * base preset key). Migrations seed one built-in per preset, so this is stable.
 */
async function builtinLayoutId(db: DbClient, builtinKey: string): Promise<number> {
  const row = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, builtinKey),
  });
  if (!row) throw new Error(`No seeded built-in layout for key "${builtinKey}"`);
  return row.id;
}

/**
 * Builds a minimal Pino-shaped logger that records `warn` messages into
 * `sink`. Fastify derives `request.log` by calling `.child()` on the app
 * logger, so the stub returns itself from `.child()` to keep capturing.
 */
function makeCaptureLogger(sink: string[]) {
  const logger = {
    warn: (arg: unknown) => {
      if (typeof arg === 'string') sink.push(arg);
    },
    info: () => {},
    error: () => {},
    debug: () => {},
    fatal: () => {},
    trace: () => {},
    silent: () => {},
    level: 'info',
    child: () => logger,
  };
  return logger;
}

/**
 * Inserts a sample dashboard with widgets for testing the render endpoint.
 */
async function seedDashboard(db: DbClient) {
  // Create a dashboard referencing the '2x1' built-in layout (2 slots).
  const layoutId = await builtinLayoutId(db, '2x1');
  const [dashboard] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Test Dashboard',
      layoutId,
      orientation: 'landscape',
    })
    .returning();

  // Create a static_text widget
  const [textWidget] = await db
    .insert(schema.widgets)
    .values({
      name: 'Hello Widget',
      type: 'static_text',
      config: JSON.stringify({ text: 'Hello World', fontSize: 24, fontWeight: 'bold' }),
      lastDataJson: JSON.stringify({ text: 'Hello World' }),
      lastFetchStatus: 'ok',
    })
    .returning();

  // Create a countdown widget
  const [countdownWidget] = await db
    .insert(schema.widgets)
    .values({
      name: 'New Year Countdown',
      type: 'countdown',
      config: JSON.stringify({
        targetDate: '2030-01-01T00:00:00',
        label: 'New Year 2030',
      }),
      lastDataJson: JSON.stringify({
        label: 'New Year 2030',
        targetDate: '2030-01-01T00:00:00.000Z',
        remainingMs: 99999999,
        days: 1157,
        hours: 9,
        minutes: 46,
        seconds: 39,
        isPast: false,
      }),
      lastFetchStatus: 'ok',
    })
    .returning();

  // Assign widgets to slots
  await db.insert(schema.dashboardWidgets).values([
    { dashboardId: dashboard!.id, widgetId: textWidget!.id, slotIndex: 0 },
    { dashboardId: dashboard!.id, widgetId: countdownWidget!.id, slotIndex: 1 },
  ]);

  return { dashboard: dashboard!, textWidget: textWidget!, countdownWidget: countdownWidget! };
}

describe('Internal render endpoint: GET /internal/render/:dashboardId', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('returns HTML containing widget content for a valid dashboard', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);
    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?device=${device.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');

    const html = response.body;

    // Should contain the full HTML structure
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('</html>');

    // Should be sized to the dashboard resolution
    expect(html).toContain('width: 800px');
    expect(html).toContain('height: 480px');

    // Should contain a CSS grid with the correct template columns/rows
    expect(html).toContain('grid-template-columns: repeat(2, 1fr)');
    expect(html).toContain('grid-template-rows: repeat(1, 1fr)');

    // Should contain the static_text widget's rendered content
    expect(html).toContain('Hello World');

    // Should contain the countdown widget's rendered content
    expect(html).toContain('New Year 2030');

    // Should reference local font files (never remote)
    expect(html).toContain('/static/fonts/Inter-Regular.woff2');
    expect(html).toContain('/static/fonts/Inter-Bold.woff2');
    expect(html).toContain('/static/icons/MaterialSymbolsOutlined.woff2');

    // Should NOT reference any remote URLs
    expect(html).not.toContain('https://fonts.googleapis.com');
    expect(html).not.toContain('https://cdn');
  });

  // ── Snapshot token path (Req 2.3) ──────────────────────────────────────

  it('renders from a registered snapshot token (?snapshot=)', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);
    const device = await seedDevice(db);

    // Build and register a device-targeted snapshot, exactly as the renderer
    // does, then point the route at the single-use token.
    const built = await buildRenderSnapshot(
      db,
      dashboard.id,
      { width: device.resolutionWidth, height: device.resolutionHeight },
      CTX,
      device.id,
    );
    expect(built.snapshot).not.toBeNull();
    const token = registerSnapshot(built.snapshot!);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?snapshot=${token}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    const html = response.body;
    // Rendered from the snapshot's captured slot data.
    expect(html).toContain('Hello World');
    expect(html).toContain('New Year 2030');
    // Sized to the snapshot's resolution.
    expect(html).toContain('width: 800px');
    expect(html).toContain('height: 480px');
    // A device-targeted snapshot renders in device mode: no empty-slot
    // placeholder background (Req 10.1).
    expect(html).not.toContain('.slot-empty {');
  });

  it('a device-less snapshot renders in preview mode (empty-slot placeholder)', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // A 2x1 dashboard with no widgets assigned → both slots are empty.
    const layoutId = await builtinLayoutId(db, '2x1');
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({ name: 'Preview Dashboard', layoutId, orientation: 'landscape' })
      .returning();

    const built = await buildRenderSnapshot(
      db,
      dashboard!.id,
      { width: 800, height: 480 },
      CTX,
      null,
    );
    const token = registerSnapshot(built.snapshot!);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard!.id}?snapshot=${token}`,
    });

    expect(response.statusCode).toBe(200);
    // Device-less snapshot → preview mode → empty-slot placeholder present.
    expect(response.body).toContain('.slot-empty {');
  });

  it('consumes the snapshot token single-use (second read → 404)', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);
    const device = await seedDevice(db);
    const built = await buildRenderSnapshot(
      db,
      dashboard.id,
      { width: device.resolutionWidth, height: device.resolutionHeight },
      CTX,
      device.id,
    );
    const token = registerSnapshot(built.snapshot!);

    const first = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?snapshot=${token}`,
    });
    expect(first.statusCode).toBe(200);

    // The token was deleted on first read, so a second use must 404.
    const second = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?snapshot=${token}`,
    });
    expect(second.statusCode).toBe(404);
    expect(second.json()).toEqual({ error: 'Snapshot not found or expired' });
  });

  it('returns 404 for an unknown snapshot token', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?snapshot=does-not-exist`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Snapshot not found or expired' });
  });

  it('returns 404 for a non-existent dashboard', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/9999?device=${device.id}`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Dashboard not found' });
  });

  it('returns 404 for a non-existent device', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?device=9999`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Device not found' });
  });

  it('returns 400 for an invalid dashboard ID', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/abc?device=${device.id}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Invalid dashboard ID' });
  });

  it('renders at the default 800×480 (preview mode) when no device param is given', async () => {
    // With `?device=` absent the route is in explicit-dimension preview mode:
    // it does NOT require a device and sizes the document to the default
    // 800×480 so a dashboard can be previewed with no device assigned.
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.body).toContain('width: 800px');
    expect(response.body).toContain('height: 480px');
  });

  it('sizes the document to explicit ?w=&h= in preview mode (no device lookup)', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?w=600&h=1024`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('width: 600px');
    expect(response.body).toContain('height: 1024px');
  });

  it('returns 400 for an invalid device ID', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}?device=abc`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Invalid device ID' });
  });

  it('renders empty slots gracefully when no widget is assigned', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // Create a dashboard with 2 slots but assign no widgets
    const layoutId = await builtinLayoutId(db, '2x1');
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Empty Dashboard',
        layoutId,
        orientation: 'landscape',
      })
      .returning();
    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard!.id}?device=${device.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;
    expect(html).toContain('slot-empty');
    expect(html).toContain('data-slot="0"');
    expect(html).toContain('data-slot="1"');
  });

  it('renders explicit fr tracks for a layout with unequal Divider_Percentages', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // A custom layout on the 2x1 base preset with an unequal column split.
    const [layout] = await db
      .insert(schema.layouts)
      .values({
        name: 'Unequal 70/30',
        builtinKey: null,
        readOnly: 0,
        basePresetKey: '2x1',
        dividerPercentages: JSON.stringify({ columnSizes: [70, 30], rowSizes: [100] }),
      })
      .returning();

    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({ name: 'Unequal Dashboard', layoutId: layout!.id, orientation: 'landscape' })
      .returning();
    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard!.id}?device=${device.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;
    // Explicit ordered fr tracks for the unequal column axis (Req 11.1).
    expect(html).toContain('grid-template-columns: 70fr 30fr;');
    // Equal-share single-track row axis stays byte-identical legacy form.
    expect(html).toContain('grid-template-rows: repeat(1, 1fr);');
  });

  it('renders repeat(N, 1fr) for a built-in-backed (equal-share) layout', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // The seeded '2x2' built-in stores equal shares → byte-identical legacy.
    const layoutId = await builtinLayoutId(db, '2x2');
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({ name: 'Equal Dashboard', layoutId, orientation: 'landscape' })
      .returning();
    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard!.id}?device=${device.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;
    expect(html).toContain('grid-template-columns: repeat(2, 1fr);');
    expect(html).toContain('grid-template-rows: repeat(2, 1fr);');
  });

  it('falls back to equal tracks on malformed dividerPercentages', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // Malformed JSON in dividerPercentages → parse returns null → undefined
    // sizes → the engine emits the legacy repeat(N, 1fr) string (Req 11.4).
    const [layout] = await db
      .insert(schema.layouts)
      .values({
        name: 'Corrupt Dividers',
        builtinKey: null,
        readOnly: 0,
        basePresetKey: '2x1',
        dividerPercentages: 'not-json{',
      })
      .returning();

    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({ name: 'Corrupt Dashboard', layoutId: layout!.id, orientation: 'landscape' })
      .returning();
    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard!.id}?device=${device.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;
    // Malformed JSON parses to null → undefined axes → equal tracks.
    expect(html).toContain('grid-template-columns: repeat(2, 1fr);');
    expect(html).toContain('grid-template-rows: repeat(1, 1fr);');
  });

  it('logs a warning and falls back to equal tracks when an axis is invalid for the preset', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    // A capturing logger: `request.log` is a child of the app logger, so the
    // stub returns itself from `.child()` and records every `warn` message.
    const warnings: string[] = [];
    const captureLogger = makeCaptureLogger(warnings);
    const app = buildApp({
      listener: 'internal',
      db,
      loggerInstance: captureLogger as never,
      staticRoot: path.join(__dirname, '..', '..', '..', 'static'),
    });

    // Well-formed JSON but the column axis is invalid for the '2x1' preset
    // (count mismatch: three tracks where two are expected). The engine falls
    // back to equal tracks and the route logs a warning identifying the axis.
    const [layout] = await db
      .insert(schema.layouts)
      .values({
        name: 'Invalid Axis',
        builtinKey: null,
        readOnly: 0,
        basePresetKey: '2x1',
        dividerPercentages: JSON.stringify({ columnSizes: [33, 33, 34], rowSizes: [100] }),
      })
      .returning();

    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({ name: 'Invalid Axis Dashboard', layoutId: layout!.id, orientation: 'landscape' })
      .returning();
    const device = await seedDevice(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard!.id}?device=${device.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;
    // Invalid column axis → fallback to equal tracks.
    expect(html).toContain('grid-template-columns: repeat(2, 1fr);');
    // A warning identifying the invalid Divider_Percentages was recorded.
    expect(
      warnings.some((w) => w.includes('Invalid Divider_Percentages') && w.includes('columns')),
    ).toBe(true);

    await app.close();
  });

  it('is NOT available on the admin listener', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const adminApp = buildApp({
      listener: 'admin',
      db,
      sessionSecret: 'test-secret-at-least-32-characters-long',
    });

    const response = await adminApp.inject({
      method: 'GET',
      url: '/internal/render/1',
    });

    // The admin listener should not serve this route (either 401 from auth hook or 404)
    expect(response.statusCode).not.toBe(200);
  });

  it('is NOT available on the image listener', async () => {
    const { db: imgDb, cleanup: c2 } = createTestDb();
    const imageApp = buildApp({ listener: 'image', db: imgDb });

    const response = await imageApp.inject({
      method: 'GET',
      url: '/internal/render/1',
    });

    expect(response.statusCode).toBe(404);
    await imageApp.close();
    c2();
  });
});

describe('Internal widget-preview endpoint: GET /internal/widget-preview/:id', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  // -------------------------------------------------------------------------
  // Requirement 2.6: computed widget previews are computed at preview time.
  // A Computed_Widget's preview must reflect the moment the preview is
  // generated, never the (potentially hours-old) persisted lastDataJson.
  // -------------------------------------------------------------------------
  it('computes a computed widget (datetime) fresh at preview time, ignoring stale lastDataJson', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    // A stale persisted snapshot from a year ago. If the preview incorrectly
    // read lastDataJson, this ISO would surface in the rendered <time> tag.
    const staleIso = '2020-01-01T00:00:00.000Z';
    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Clock',
        type: 'datetime',
        config: JSON.stringify({ formatPattern: 'YYYY-MM-DDTHH:mm:ss' }),
        lastDataJson: JSON.stringify({ iso: staleIso, formatted: '2020-01-01 (stale)' }),
        lastFetchStatus: 'ok',
      })
      .returning();

    const before = Date.now();
    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget!.id}`,
    });
    const after = Date.now();

    expect(response.statusCode).toBe(200);
    const html = response.body;

    // The stale persisted data must NOT appear in the preview.
    expect(html).not.toContain(staleIso);
    expect(html).not.toContain('(stale)');

    // The rendered <time datetime="..."> must carry a freshly-computed ISO
    // within the request window — proving data was computed at preview time.
    const match = html.match(/datetime="([^"]+)"/);
    expect(match).not.toBeNull();
    const renderedMs = new Date(match![1]!).getTime();
    expect(renderedMs).toBeGreaterThanOrEqual(before - 1000);
    expect(renderedMs).toBeLessThanOrEqual(after + 1000);
  });

  // -------------------------------------------------------------------------
  // Static widget previews likewise come from the provider (config), not from
  // a diverged persisted lastDataJson.
  // -------------------------------------------------------------------------
  it('computes a static widget (static_text) fresh from config, ignoring stale lastDataJson', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Label',
        type: 'static_text',
        config: JSON.stringify({ text: 'Fresh config text' }),
        // A diverged, stale snapshot — must not leak into the preview.
        lastDataJson: JSON.stringify({ text: 'Old stale text' }),
        lastFetchStatus: 'ok',
      })
      .returning();

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget!.id}`,
    });

    expect(response.statusCode).toBe(200);
    const html = response.body;
    expect(html).toContain('Fresh config text');
    expect(html).not.toContain('Old stale text');
  });

  // -------------------------------------------------------------------------
  // Remote widgets keep their established behaviour: on a fetch failure with
  // no config override, the preview falls back to the stored lastDataJson so
  // it can still show the last-good data. The finance provider throws before
  // any network call when the API key is missing, giving a deterministic
  // offline failure.
  // -------------------------------------------------------------------------
  it('falls back to stored lastDataJson for a remote widget when the live fetch fails (no override)', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const storedData = {
      quotes: [
        {
          symbol: 'ACME',
          name: 'Acme Corp',
          available: true,
          price: 123.45,
          currency: 'USD',
          changePercent: 1.5,
        },
      ],
      walletMixedCurrency: false,
      generatedAt: '2024-01-01T00:00:00.000Z',
      labels: {
        unavailable: 'N/A',
        walletTotal: 'Total',
        mixedCurrency: 'mixed',
      },
    };

    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Portfolio',
        type: 'finance',
        // No apiKey → finance provider.fetch throws synchronously (offline).
        config: JSON.stringify({ holdings: [{ symbol: 'ACME' }] }),
        lastDataJson: JSON.stringify(storedData),
        lastFetchStatus: 'ok',
      })
      .returning();

    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget!.id}`,
    });

    expect(response.statusCode).toBe(200);
    // The stored last-good data was used as the fallback and rendered.
    expect(response.body).toContain('Acme Corp');
  });

  // -------------------------------------------------------------------------
  // When a config override is present, a remote fetch failure is NOT masked by
  // stored data — the caller is explicitly testing the overridden config.
  // -------------------------------------------------------------------------
  it('does not fall back to stored data for a remote widget when a config override is present', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const storedData = {
      quotes: [
        {
          symbol: 'ACME',
          name: 'Acme Corp',
          available: true,
          price: 1,
          currency: 'USD',
          changePercent: 0,
        },
      ],
      walletMixedCurrency: false,
      generatedAt: '2024-01-01T00:00:00.000Z',
      labels: { unavailable: 'N/A', walletTotal: 'Total', mixedCurrency: 'mixed' },
    };

    const [widget] = await db
      .insert(schema.widgets)
      .values({
        name: 'Portfolio',
        type: 'finance',
        config: JSON.stringify({ apiKey: 'k', holdings: [{ symbol: 'ACME' }] }),
        lastDataJson: JSON.stringify(storedData),
        lastFetchStatus: 'ok',
      })
      .returning();

    // Override omits the apiKey → fetch throws; with an override the stored
    // last-good data must NOT be used.
    const override = encodeURIComponent(JSON.stringify({ holdings: [{ symbol: 'ACME' }] }));
    const response = await app.inject({
      method: 'GET',
      url: `/internal/widget-preview/${widget!.id}?config=${override}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('Acme Corp');
  });

  it('returns 400 for an invalid widget ID', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;
    void db;

    const response = await app.inject({
      method: 'GET',
      url: '/internal/widget-preview/abc',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Invalid widget ID' });
  });

  it('returns 404 for a non-existent widget', async () => {
    const { app, cleanup: c } = setupInternalApp();
    cleanup = c;

    const response = await app.inject({
      method: 'GET',
      url: '/internal/widget-preview/9999',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Widget not found' });
  });
});
