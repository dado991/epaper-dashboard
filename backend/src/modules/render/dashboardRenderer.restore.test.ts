/**
 * A restore and renders must not interleave (restore gate + generation guard):
 *
 * - a render that started before a restore never persists a result after it
 *   (its revision stamp would belong to the pre-restore installation and could
 *   look current on a restored dashboard that reuses the id);
 * - no new render starts while the gate is active (including a queued follow-up);
 * - renders work normally again after the restore.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { RestoreGate } from '../backup/restoreGate.js';
import { assignWidgetToSlot } from '../dashboards/service.js';
import { updateWidget } from '../widgets/service.js';
import { DashboardRenderer, type RenderFetcher } from './dashboardRenderer.js';

async function png(): Promise<Buffer> {
  return sharp(Buffer.alloc(16, 40), { raw: { width: 4, height: 4, channels: 1 } })
    .png()
    .toBuffer();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('DashboardRenderer across a restore', () => {
  let db: DbClient;
  let cleanup: () => void;
  let gate: RestoreGate;
  let renderer: DashboardRenderer;
  let dashboardId: number;
  let deviceId: number;
  let widgetId: number;
  let calls: number;
  let hold: ReturnType<typeof deferred> | undefined;
  let entered: ReturnType<typeof deferred>;

  const cacheRows = () => db.select().from(schema.renderCache).all();

  beforeEach(async () => {
    ({ db, cleanup } = createTestDb());
    await db.insert(schema.settings).values({
      adminUsername: 'admin',
      adminPasswordHash: 'x',
      timezone: 'UTC',
      unitSystem: 'metric',
    });
    const layout = await db.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    const [dashboard] = await db
      .insert(schema.dashboards)
      .values({ name: 'Dash', layoutId: layout!.id, orientation: 'landscape' })
      .returning();
    const [device] = await db
      .insert(schema.devices)
      .values({
        name: 'Dev',
        deviceTokenHash: 'hash-restore-test',
        resolutionWidth: 4,
        resolutionHeight: 4,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
        conversionThreshold: 128,
        imageFormat: 'png',
      })
      .returning();
    const [widget] = await db
      .insert(schema.widgets)
      .values({ name: 'W', type: 'static_text', config: JSON.stringify({ text: 'before' }) })
      .returning();
    dashboardId = dashboard!.id;
    deviceId = device!.id;
    widgetId = widget!.id;
    await assignWidgetToSlot(db, dashboardId, 0, widgetId);

    calls = 0;
    hold = undefined;
    entered = deferred();
    gate = new RestoreGate();
    const fetcher: RenderFetcher = async () => {
      calls += 1;
      entered.resolve();
      await hold?.promise;
      return png();
    };
    renderer = new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher,
      restoreGate: gate,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('a render started before begin() persists nothing after end()', async () => {
    hold = deferred();
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered.promise;

    gate.begin();
    // Stand-in for the apply step: the restored installation has no cache rows.
    db.delete(schema.renderCache).run();
    gate.end();
    hold.resolve();

    expect(await render).toBeNull();
    expect(cacheRows()).toHaveLength(0);
  });

  it('a render started before begin() persists nothing when it finishes while still gated', async () => {
    hold = deferred();
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered.promise;

    gate.begin();
    hold.resolve();
    expect(await render).toBeNull();
    gate.end();

    expect(cacheRows()).toHaveLength(0);
  });

  it('renderNow while the gate is active returns null without a screenshot', async () => {
    gate.begin();
    expect(await renderer.renderNow(dashboardId, deviceId)).toBeNull();
    expect(calls).toBe(0);
    expect(cacheRows()).toHaveLength(0);
  });

  it('a queued follow-up render does not start once a restore has begun', async () => {
    hold = deferred();
    const first = renderer.renderNow(dashboardId, deviceId);
    await entered.promise;
    await updateWidget(db, widgetId, { config: { text: 'after' } });
    const outdated = renderer.renderNow(dashboardId, deviceId); // queued as the follow-up
    gate.begin();
    hold.resolve();

    expect(await Promise.all([first, outdated])).toEqual([null, null]);
    expect(calls).toBe(1);
    expect(cacheRows()).toHaveLength(0);
  });

  it('a render dropped by a restore records no render-error event', async () => {
    hold = deferred();
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered.promise;
    gate.begin();
    gate.end();
    hold.resolve();
    expect(await render).toBeNull();
    expect(
      db
        .select()
        .from(schema.events)
        .all()
        .filter((e) => e.eventType.startsWith('dashboard-render')),
    ).toHaveLength(0);
  });
  it('renders and persists normally again after the restore', async () => {
    hold = deferred();
    const stale = renderer.renderNow(dashboardId, deviceId);
    await entered.promise;
    gate.begin();
    gate.end();
    hold.resolve();
    expect(await stale).toBeNull();

    hold = undefined;
    const image = await renderer.renderNow(dashboardId, deviceId);
    expect(image).not.toBeNull();
    expect(cacheRows()).toHaveLength(1);
  });
});
