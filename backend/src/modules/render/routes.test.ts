import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';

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
async function seedDevice(db: DbClient, overrides: Partial<typeof schema.devices.$inferInsert> = {}) {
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
 * Inserts a sample dashboard with widgets for testing the render endpoint.
 */
async function seedDashboard(db: DbClient) {
  // Create a dashboard with '2x1' layout (2 slots)
  const [dashboard] = await db
    .insert(schema.dashboards)
    .values({
      name: 'Test Dashboard',
      layoutTemplate: '2x1',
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

  it('returns 400 when the device query param is missing', async () => {
    const { app, db, cleanup: c } = setupInternalApp();
    cleanup = c;

    const { dashboard } = await seedDashboard(db);

    const response = await app.inject({
      method: 'GET',
      url: `/internal/render/${dashboard.id}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'Invalid device ID' });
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
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({
        name: 'Empty Dashboard',
        layoutTemplate: '2x1',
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
