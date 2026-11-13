/**
 * Regression tests for render-cache revisions: concurrent edits are never lost.
 *
 * A render is held inside the screenshot step (the injected fetcher), a REAL
 * service performs the edit, then the render is released:
 *
 *   A  first render in flight (no cache row yet): the persisted row must be
 *      behind the post-edit revision.
 *   B  re-render in flight (row exists): finishing must not hide the edit.
 *   C  a request after the edit must not join the pre-edit render: it waits for
 *      one follow-up render (a non-outdated joiner still coalesces; several
 *      outdated joiners share the single follow-up).
 *   F  the render fails: the row stays stale and the next render succeeds.
 *
 * Plus: the skip path respects the stamps, render-time fetches and name-only
 * edits never bump a revision, and updateDashboard bumps only after its slot
 * cleanup.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import sharp from 'sharp';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { assignWidgetToSlot, updateDashboard } from '../dashboards/service.js';
import { updateDevice } from '../devices/service.js';
import { createLayout, updateLayout } from '../layouts/service.js';
import { updateSettings } from '../settings/service.js';
import { downloadWidgetImage, updateWidget } from '../widgets/service.js';
import { getProvider } from '../widgets/providers/index.js';
import { DashboardRenderer, type RenderFetcher } from './dashboardRenderer.js';
import { takeSnapshot } from './renderSnapshot.js';
import { isStale as rowIsStale, readRevision } from './revisions.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** A 4x4 PNG whose grey level identifies which render produced it. */
async function pngWithLevel(level: number): Promise<Buffer> {
  return sharp(Buffer.alloc(16, level), { raw: { width: 4, height: 4, channels: 1 } })
    .png()
    .toBuffer();
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function builtinLayoutId(db: DbClient, key: string): Promise<number> {
  const layout = await db.query.layouts.findFirst({ where: eq(schema.layouts.builtinKey, key) });
  return layout!.id;
}

async function seedDashboard(db: DbClient, layoutKey = 'single', name = 'Dash') {
  const [row] = await db
    .insert(schema.dashboards)
    .values({ name, layoutId: await builtinLayoutId(db, layoutKey), orientation: 'landscape' })
    .returning();
  return row!;
}

async function seedDevice(db: DbClient, name = 'Dev') {
  const [row] = await db
    .insert(schema.devices)
    .values({
      name,
      deviceTokenHash: `hash-${name}-${Math.random().toString(36).slice(2)}`,
      resolutionWidth: 4,
      resolutionHeight: 4,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'threshold',
      conversionThreshold: 128,
      imageFormat: 'png',
    })
    .returning();
  return row!;
}

async function seedTextWidget(db: DbClient, dashboardId: number, text: string, slot = 0) {
  const [widget] = await db
    .insert(schema.widgets)
    .values({ name: 'W', type: 'static_text', config: JSON.stringify({ text }) })
    .returning();
  await assignWidgetToSlot(db, dashboardId, slot, widget!.id);
  return widget!;
}

async function findCache(db: DbClient, dashboardId: number, deviceId: number) {
  return db.query.renderCache.findFirst({
    where: and(
      eq(schema.renderCache.dashboardId, dashboardId),
      eq(schema.renderCache.deviceId, deviceId),
    ),
  });
}

async function isStale(db: DbClient, dashboardId: number, deviceId: number): Promise<boolean> {
  const row = await findCache(db, dashboardId, deviceId);
  return rowIsStale(row!, readRevision(db, dashboardId));
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('render-cache revisions: concurrent edits are never lost', () => {
  let db: DbClient;
  let cleanup: () => void;
  let dashboardId: number;
  let deviceId: number;
  let widgetId: number;

  /** What each screenshot call saw (the snapshot JSON), in call order. */
  let seen: string[];
  /** Per-call hooks: index -> behaviour while "inside the screenshot step". */
  let hooks: Array<(() => Promise<void>) | undefined>;
  let fail: Set<number>;
  let entered: Array<ReturnType<typeof deferred<void>>>;
  let renderer: DashboardRenderer;

  beforeEach(async () => {
    ({ db, cleanup } = createTestDb());
    await db.insert(schema.settings).values({
      adminUsername: 'admin',
      adminPasswordHash: 'x',
      timezone: 'UTC',
      unitSystem: 'metric',
    });
    const dashboard = await seedDashboard(db);
    const device = await seedDevice(db);
    dashboardId = dashboard.id;
    deviceId = device.id;
    widgetId = (await seedTextWidget(db, dashboardId, 'before')).id;
    seen = [];
    hooks = [];
    fail = new Set();
    entered = Array.from({ length: 8 }, () => deferred<void>());
    const fetcher: RenderFetcher = async (url) => {
      const index = seen.length;
      const token = new URL(url).searchParams.get('snapshot')!;
      seen.push(JSON.stringify(takeSnapshot(token)));
      entered[index]!.resolve();
      await hooks[index]?.();
      if (fail.has(index)) throw new Error('screenshot failed');
      // Threshold conversion at 128: alternate dark/light so consecutive renders differ.
      return pngWithLevel(index % 2 === 0 ? 40 : 220);
    };
    renderer = new DashboardRenderer({
      db,
      internalRenderBaseUrl: 'http://localhost:8082',
      fetcher,
    });
  });

  afterEach(() => {
    cleanup();
  });

  const editText = (text: string) => updateWidget(db, widgetId, { config: { text } });

  it('A: first render in flight, edit during it: the persisted row is behind the edit', async () => {
    const gate = deferred();
    hooks[0] = () => gate.promise;
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered[0]!.promise;
    await editText('after'); // no render_cache row exists yet
    gate.resolve();
    await render;

    expect(seen[0]).toContain('before');
    expect(await isStale(db, dashboardId, deviceId)).toBe(true);

    await renderer.renderNow(dashboardId, deviceId);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('after');
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
  });

  it('B: re-render in flight, edit during it: finishing does not hide the edit', async () => {
    await renderer.renderNow(dashboardId, deviceId);
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
    await editText('middle'); // row is now stale, so the next render is a full one
    const gate = deferred();
    hooks[1] = () => gate.promise;
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered[1]!.promise;
    await editText('after');
    gate.resolve();
    await render;

    expect(seen[1]).toContain('middle');
    expect(await isStale(db, dashboardId, deviceId)).toBe(true);

    await renderer.renderNow(dashboardId, deviceId);
    expect(seen[2]).toContain('after');
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
  });

  it('C: a request after the edit gets the post-edit image from a follow-up render', async () => {
    const gate = deferred();
    hooks[0] = () => gate.promise;
    const first = renderer.renderNow(dashboardId, deviceId);
    await entered[0]!.promise;
    await editText('after');
    const afterEdit = renderer.renderNow(dashboardId, deviceId); // outdated vs the running render
    gate.resolve();
    const [firstImage, afterEditImage] = await Promise.all([first, afterEdit]);

    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain('before');
    expect(seen[1]).toContain('after');
    // The follow-up's image, not the pre-edit one.
    expect(afterEditImage!.equals(firstImage!)).toBe(false);
    const row = await findCache(db, dashboardId, deviceId);
    expect(row!.imageData.equals(afterEditImage!)).toBe(true);
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
  });

  it('C: callers that are not outdated still coalesce into one render', async () => {
    const gate = deferred();
    hooks[0] = () => gate.promise;
    const a = renderer.renderNow(dashboardId, deviceId);
    await entered[0]!.promise;
    const b = renderer.renderNow(dashboardId, deviceId);
    const c = renderer.renderNow(dashboardId, deviceId);
    gate.resolve();
    await Promise.all([a, b, c]);
    expect(seen).toHaveLength(1);
  });

  it('C: several outdated callers share one follow-up: two renders in total, not three', async () => {
    const gate = deferred();
    hooks[0] = () => gate.promise;
    const first = renderer.renderNow(dashboardId, deviceId);
    await entered[0]!.promise;
    await editText('after');
    const o1 = renderer.renderNow(dashboardId, deviceId);
    const o2 = renderer.renderNow(dashboardId, deviceId);
    const o3 = renderer.renderNow(dashboardId, deviceId);
    gate.resolve();
    const results = await Promise.all([first, o1, o2, o3]);
    expect(seen).toHaveLength(2);
    expect(results[1]!.equals(results[2]!)).toBe(true);
    expect(results[2]!.equals(results[3]!)).toBe(true);
  });

  it('failure: the render fails after an edit: the row stays stale and the next render succeeds', async () => {
    await renderer.renderNow(dashboardId, deviceId); // call 0 builds a fresh row
    const before = await findCache(db, dashboardId, deviceId);
    const gate = deferred();
    await editText('after');
    hooks[1] = () => gate.promise;
    fail.add(1);
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered[1]!.promise;
    gate.resolve();
    expect(await render).toBeNull();

    // Nothing persisted: the old row and its stamps are untouched, so it is stale.
    const after = await findCache(db, dashboardId, deviceId);
    expect(after!.imageData.equals(before!.imageData)).toBe(true);
    expect(after!.generatedAt).toBe(before!.generatedAt);
    expect(await isStale(db, dashboardId, deviceId)).toBe(true);

    await renderer.renderNow(dashboardId, deviceId);
    expect(seen[2]).toContain('after');
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
  });

  it('failure: an edit during a failing render keeps the existing row stale; a retry serves the edit', async () => {
    await renderer.renderNow(dashboardId, deviceId); // call 0: fresh row
    await editText('middle'); // row stale, so the next render is a full one
    const before = await findCache(db, dashboardId, deviceId);
    const gate = deferred();
    hooks[1] = () => gate.promise;
    fail.add(1);
    const render = renderer.renderNow(dashboardId, deviceId);
    await entered[1]!.promise;
    await editText('after'); // real edit while the render is held
    gate.resolve();
    expect(await render).toBeNull();
    const after = await findCache(db, dashboardId, deviceId);
    expect(after!.imageData.equals(before!.imageData)).toBe(true);
    expect(after!.dashboardRev).toBe(before!.dashboardRev);
    expect(after!.generatedAt).toBe(before!.generatedAt);
    expect(await isStale(db, dashboardId, deviceId)).toBe(true);
    await renderer.renderNow(dashboardId, deviceId); // separate successful retry
    expect(seen[2]).toContain('after');
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
  });
  it('failure: a failing running render does not stop the follow-up for an outdated caller', async () => {
    const gate = deferred();
    hooks[0] = () => gate.promise;
    fail.add(0);
    const first = renderer.renderNow(dashboardId, deviceId);
    await entered[0]!.promise;
    await editText('after');
    const outdated = renderer.renderNow(dashboardId, deviceId);
    gate.resolve();
    expect(await first).toBeNull();
    expect(await outdated).not.toBeNull();
    expect(seen[1]).toContain('after');
  });

  it('skip path: matching revision and fingerprint only advance checked_at', async () => {
    await renderer.renderNow(dashboardId, deviceId);
    const first = await findCache(db, dashboardId, deviceId);
    await new Promise((r) => setTimeout(r, 5));
    await renderer.renderNow(dashboardId, deviceId);
    const second = await findCache(db, dashboardId, deviceId);
    expect(seen).toHaveLength(1);
    expect(second!.dashboardRev).toBe(first!.dashboardRev);
    expect(second!.generatedAt).toBe(first!.generatedAt);
    expect(second!.checkedAt).not.toBe(first!.checkedAt);
  });

  it('skip path: a behind revision forces a full render even when the fingerprint is equal', async () => {
    await renderer.renderNow(dashboardId, deviceId);
    // A visual-neutral revision bump: same snapshot, same fingerprint.
    await updateDashboard(db, dashboardId, { boxBackground: '#ffffff' });
    await updateDashboard(db, dashboardId, { boxBackground: 'transparent' });
    await renderer.renderNow(dashboardId, deviceId);
    expect(seen).toHaveLength(2);
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
  });

  it('settings and device profile changes bump nothing and leave cached rows non-stale', async () => {
    const other = await seedDevice(db, 'Other');
    await renderer.renderNow(dashboardId, deviceId);
    await renderer.renderNow(dashboardId, other.id);
    // Thumbnails stamp only the dashboard revision, so these changes leave them fresh.
    await db.insert(schema.dashboardPreviews).values({
      dashboardId,
      imageData: Buffer.from([1]),
      generatedAt: new Date().toISOString(),
      dashboardRev: readRevision(db, dashboardId),
    });
    const before = readRevision(db, dashboardId);
    await updateDevice(db, deviceId, { imageFormat: 'jpeg' });
    await updateSettings(db, { timezone: 'Europe/Rome' });
    await updateSettings(db, { language: 'it' });
    expect(readRevision(db, dashboardId)).toBe(before);
    expect(await isStale(db, dashboardId, deviceId)).toBe(false);
    expect(await isStale(db, dashboardId, other.id)).toBe(false);
    const preview = await db.query.dashboardPreviews.findFirst();
    expect(rowIsStale(preview!, readRevision(db, dashboardId))).toBe(false);
    // A real dashboard edit does make the thumbnail stale.
    await editText('changed');
    expect(rowIsStale(preview!, readRevision(db, dashboardId))).toBe(true);
  });

  it('after a timezone change the next render check produces a new image because the fingerprint differs', async () => {
    const dash = await seedDashboard(db, 'single', 'Clock');
    const [clock] = await db
      .insert(schema.widgets)
      .values({
        name: 'Clock',
        type: 'datetime',
        config: JSON.stringify({ formatPattern: 'HH' }),
      })
      .returning();
    await assignWidgetToSlot(db, dash.id, 0, clock!.id);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2025-01-01T12:00:00.000Z'));
      await renderer.renderNow(dash.id, deviceId);
      expect(seen).toHaveLength(1);
      // Same state, same clock: the check skips the screenshot.
      await renderer.renderNow(dash.id, deviceId);
      expect(seen).toHaveLength(1);

      await updateSettings(db, { timezone: 'Asia/Tokyo' });
      expect(await isStale(db, dash.id, deviceId)).toBe(false); // nothing marked
      await renderer.renderNow(dash.id, deviceId); // the next due check
      expect(seen).toHaveLength(2);
      expect(seen[1]).toContain('21');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a render-time widget data fetch does not bump any revision', async () => {
    const [weather] = await db
      .insert(schema.widgets)
      .values({
        name: 'Weather',
        type: 'weather',
        config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
        minFetchIntervalSeconds: 3600,
        lastFetchStatus: 'pending',
      })
      .returning();
    await db
      .insert(schema.dashboardWidgets)
      .values({ dashboardId, widgetId: weather!.id, slotIndex: 1 })
      .onConflictDoNothing();
    // Slot 1 does not exist in the 'single' preset; use a 2-slot layout instead.
    const dash2 = await seedDashboard(db, '2x1', 'Two');
    await db.insert(schema.dashboardWidgets).values({
      dashboardId: dash2.id,
      widgetId: weather!.id,
      slotIndex: 0,
    });
    const fetchSpy = vi.spyOn(getProvider('weather')!, 'fetch').mockResolvedValue({ ok: true });
    try {
      const before = readRevision(db, dash2.id);
      await renderer.renderNow(dash2.id, deviceId);
      expect(fetchSpy).toHaveBeenCalled();
      const after = readRevision(db, dash2.id);
      expect(after).toEqual(before);
      const stored = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, weather!.id),
      });
      expect(stored!.lastDataJson).not.toBeNull();
      expect(await isStale(db, dash2.id, deviceId)).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('updateDashboard bumps only after the out-of-range slot cleanup', async () => {
    const dash = await seedDashboard(db, '2x1', 'Shrink');
    await seedTextWidget(db, dash.id, 'left', 0);
    await seedTextWidget(db, dash.id, 'right', 1);
    const singleId = await builtinLayoutId(db, 'single');
    const slotCount = () =>
      db
        .select()
        .from(schema.dashboardWidgets)
        .where(eq(schema.dashboardWidgets.dashboardId, dash.id))
        .all().length;
    const startRev = readRevision(db, dash.id);
    let done = false;
    const update = updateDashboard(db, dash.id, { layoutId: singleId }).finally(() => {
      done = true;
    });
    // Sample between every step of the update: whenever the new revision is
    // visible, the removed slot must already be gone.
    let sawBump = false;
    while (!done) {
      if (readRevision(db, dash.id) > startRev) {
        sawBump = true;
        expect(slotCount()).toBe(1);
      }
      await Promise.resolve();
    }
    await update;
    expect(sawBump || readRevision(db, dash.id) > startRev).toBe(true);
    expect(slotCount()).toBe(1);
  });
});

describe('render revisions: only visual changes bump', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(async () => {
    ({ db, cleanup } = createTestDb());
    await db.insert(schema.settings).values({
      adminUsername: 'admin',
      adminPasswordHash: 'x',
      timezone: 'UTC',
      unitSystem: 'metric',
    });
  });
  afterEach(() => {
    cleanup();
  });

  function allRevisions() {
    return {
      dashboards: db
        .select({ id: schema.dashboards.id, r: schema.dashboards.revision })
        .from(schema.dashboards)
        .all(),
    };
  }

  it('name-only / non-visual edits leave every revision untouched', async () => {
    const layout = await createLayout(db, {
      name: 'Custom',
      basePresetKey: 'single',
      dividerPercentages: { columnSizes: [100], rowSizes: [100] },
    });
    const dashboard = await seedDashboard(db);
    const device = await seedDevice(db);
    const widget = await seedTextWidget(db, dashboard.id, 'hi');
    const before = allRevisions();

    await updateWidget(db, widget.id, { name: 'Renamed' });
    await updateWidget(db, widget.id, { minFetchIntervalSeconds: 60 });
    await updateWidget(db, widget.id, { config: { text: 'hi' } }); // identical resave
    await updateDashboard(db, dashboard.id, { name: 'Renamed' });
    await updateDashboard(db, dashboard.id, { refreshIntervalSeconds: 600 });
    await updateLayout(db, layout.id, { name: 'Renamed layout' });
    await updateDevice(db, device.id, { name: 'Renamed device' });
    await updateDevice(db, device.id, { renderMode: 'scheduled' });
    await updateDevice(db, device.id, { minRenderIntervalSeconds: 900 });
    await updateSettings(db, { theme: 'dark' });
    await updateSettings(db, { eventRetentionHours: 24 });
    // Lazy tier: profile and global-setting changes bump nothing either.
    await updateDevice(db, device.id, { resolutionWidth: 8 });
    await updateSettings(db, { timezone: 'Europe/Rome' });
    await updateSettings(db, { language: 'it' });

    expect(allRevisions()).toEqual(before);
  });

  it('visual edits bump exactly the affected dashboards once', async () => {
    const dashboard = await seedDashboard(db);
    const other = await seedDashboard(db, 'single', 'Other');
    const widget = await seedTextWidget(db, dashboard.id, 'hi');
    const before = allRevisions();
    const rev = (id: number) => allRevisions().dashboards.find((d) => d.id === id)!.r;

    await updateWidget(db, widget.id, { config: { text: 'changed' } });
    expect(rev(dashboard.id)).toBe(before.dashboards.find((d) => d.id === dashboard.id)!.r + 1);
    expect(rev(other.id)).toBe(before.dashboards.find((d) => d.id === other.id)!.r);
  });
  it('re-assigning the same widget to a slot bumps nothing', async () => {
    const dashboard = await seedDashboard(db, 'single', 'Same');
    const widget = await seedTextWidget(db, dashboard.id, 'hi');
    const before = allRevisions();
    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);
    expect(allRevisions()).toEqual(before);
  });
  describe('url image download', () => {
    let imageDir: string;
    let prevImageDir: string | undefined;
    beforeEach(() => {
      imageDir = mkdtempSync(path.join(tmpdir(), 'epaper-rev-img-'));
      prevImageDir = process.env.WIDGET_IMAGE_DIR;
      process.env.WIDGET_IMAGE_DIR = imageDir;
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      if (prevImageDir === undefined) delete process.env.WIDGET_IMAGE_DIR;
      else process.env.WIDGET_IMAGE_DIR = prevImageDir;
      rmSync(imageDir, { recursive: true, force: true });
    });
    it('bumps only when the downloaded content changed', async () => {
      let level = 10;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(await pngWithLevel(level), {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            }),
        ),
      );
      const dashboard = await seedDashboard(db, 'single', 'Img');
      const [w] = await db
        .insert(schema.widgets)
        .values({
          name: 'Img',
          type: 'static_image',
          config: JSON.stringify({ imageSourceMode: 'url', sourceUrl: 'http://example.com/a.png' }),
        })
        .returning();
      await assignWidgetToSlot(db, dashboard.id, 0, w!.id);
      const rev = () => allRevisions().dashboards.find((d) => d.id === dashboard.id)!.r;
      const r0 = rev();
      await downloadWidgetImage(db, w!.id, 'http://example.com/a.png');
      expect(rev()).toBe(r0 + 1); // first download: new content
      await downloadWidgetImage(db, w!.id, 'http://example.com/a.png');
      expect(rev()).toBe(r0 + 1); // same bytes: no bump
      level = 200;
      await downloadWidgetImage(db, w!.id, 'http://example.com/a.png');
      expect(rev()).toBe(r0 + 2); // different bytes: bump
    });

    it('bumps when an older overlapping download overwrites a newer one', async () => {
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((res) => {
        releaseSlow = res;
      });
      const bodyA = await pngWithLevel(10);
      const bodyB = await pngWithLevel(200);
      let calls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          calls += 1;
          if (calls === 1) {
            await slowGate; // D1: slow, yields A
            return new Response(bodyA, { status: 200, headers: { 'Content-Type': 'image/png' } });
          }
          return new Response(bodyB, { status: 200, headers: { 'Content-Type': 'image/png' } });
        }),
      );
      const dashboard = await seedDashboard(db, 'single', 'ImgOverlap');
      const [w] = await db
        .insert(schema.widgets)
        .values({
          name: 'Img',
          type: 'static_image',
          config: JSON.stringify({ imageSourceMode: 'url', sourceUrl: 'http://example.com/a.png' }),
        })
        .returning();
      await assignWidgetToSlot(db, dashboard.id, 0, w!.id);
      const rev = () => allRevisions().dashboards.find((d) => d.id === dashboard.id)!.r;

      const d1 = downloadWidgetImage(db, w!.id, 'http://example.com/a.png');
      await downloadWidgetImage(db, w!.id, 'http://example.com/a.png'); // D2 yields B
      const afterB = rev(); // a render stamping this revision caches B
      releaseSlow();
      await d1; // D1 overwrites B with A
      expect(rev()).toBe(afterB + 1); // older completion must bump, leaving the B cache stale
    });
  });
});
