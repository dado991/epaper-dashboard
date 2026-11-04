import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { createDashboard, assignWidgetToSlot } from '../dashboards/service.js';
import {
  createWidget,
  deleteWidget,
  updateWidget,
  WidgetInUseError,
  WidgetNotFoundError,
} from './service.js';
import { normalizeWidgetConfigs } from '../../db/seed.js';

describe('deleteWidget', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('throws WidgetInUseError and does not mutate anything when the widget is assigned to a dashboard', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const widget = await createWidget(db, {
      name: 'In-Use',
      type: 'static_text',
      config: { text: 'Hello' },
    });

    const singleLayout = await db.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    const dashboard = await createDashboard(db, {
      name: 'Host',
      layoutId: singleLayout!.id,
      orientation: 'landscape',
    });

    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);

    await expect(deleteWidget(db, widget.id)).rejects.toBeInstanceOf(WidgetInUseError);

    // Clean no-op: the widget still exists and the assignment is untouched.
    const stillThere = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget.id),
    });
    expect(stillThere).toBeDefined();

    const assignment = await db.query.dashboardWidgets.findMany({
      where: eq(schema.dashboardWidgets.widgetId, widget.id),
    });
    expect(assignment).toHaveLength(1);
  });

  it('exposes the referencing dashboard ids on the error', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const widget = await createWidget(db, {
      name: 'In-Use',
      type: 'static_text',
      config: { text: 'Hello' },
    });
    const singleLayout = await db.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    const dashboard = await createDashboard(db, {
      name: 'Host',
      layoutId: singleLayout!.id,
      orientation: 'landscape',
    });
    await assignWidgetToSlot(db, dashboard.id, 0, widget.id);

    try {
      await deleteWidget(db, widget.id);
      expect.unreachable('deleteWidget should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(WidgetInUseError);
      expect((err as WidgetInUseError).dashboardIds).toEqual([dashboard.id]);
    }
  });

  it('deletes a widget that is not assigned to any dashboard', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const widget = await createWidget(db, {
      name: 'Free',
      type: 'static_text',
      config: { text: 'Bye' },
    });

    await deleteWidget(db, widget.id);

    const gone = await db.query.widgets.findFirst({
      where: eq(schema.widgets.id, widget.id),
    });
    expect(gone).toBeUndefined();
  });

  it('throws WidgetNotFoundError for a missing widget', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    await expect(deleteWidget(db, 9999)).rejects.toBeInstanceOf(WidgetNotFoundError);
  });
});

// ---------------------------------------------------------------------------
// No conversion keys after save or normalisation (Req 9.1, 9.2).
//
// Phase 4 removed the per-widget conversion settings: the GUI no longer sends
// `conversionMode` / `thresholdValue`, so a normal create/update stores a
// config free of them. The widgets service persists `input.config` verbatim
// (it does not itself strip keys), so the belt-and-braces cleanup for any
// legacy keys that *do* slip in (an old GUI build, or a config carried in from
// a restored backup) is the idempotent startup step `normalizeWidgetConfigs`.
// These tests pin both halves of that contract end to end against a real DB.
// ---------------------------------------------------------------------------

describe('widget config has no conversion keys after save / normalisation (Req 9.1, 9.2)', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  /** Reads the raw stored config JSON object for a widget id. */
  async function storedConfig(
    db: ReturnType<typeof createTestDb>['db'],
    id: number,
  ): Promise<Record<string, unknown>> {
    const row = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, id) });
    expect(row, `missing widget ${id}`).toBeDefined();
    return JSON.parse(row!.config) as Record<string, unknown>;
  }

  it('a widget created with a clean config stores no conversionMode / thresholdValue', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const widget = await createWidget(db, {
      name: 'Clean',
      type: 'static_text',
      config: { text: 'hello', fontSize: 24 },
    });

    const config = await storedConfig(db, widget.id);
    expect(config).toEqual({ text: 'hello', fontSize: 24 });
    expect(config).not.toHaveProperty('conversionMode');
    expect(config).not.toHaveProperty('thresholdValue');
  });

  it('updating a widget with a clean config keeps the stored config free of conversion keys', async () => {
    const { db, cleanup: c } = createTestDb();
    cleanup = c;

    const widget = await createWidget(db, {
      name: 'Updatable',
      type: 'static_text',
      config: { text: 'before' },
    });

    await updateWidget(db, widget.id, { config: { text: 'after', fontSize: 18 } });

    const config = await storedConfig(db, widget.id);
    expect(config).toEqual({ text: 'after', fontSize: 18 });
    expect(config).not.toHaveProperty('conversionMode');
    expect(config).not.toHaveProperty('thresholdValue');
  });

  it('normalizeWidgetConfigs strips conversion keys that a legacy caller managed to store', async () => {
    const { db, sqlite, cleanup: c } = createTestDb();
    cleanup = c;

    // Simulate a widget stored by an old GUI build that still wrote the two
    // rendering-pipeline keys into the config. The service persists config
    // verbatim, so they land in the row...
    const widget = await createWidget(db, {
      name: 'Legacy',
      type: 'static_text',
      config: { text: 'legacy', conversionMode: 'dither', thresholdValue: 200, fontSize: 12 },
    });
    const before = await storedConfig(db, widget.id);
    expect(before).toHaveProperty('conversionMode', 'dither');
    expect(before).toHaveProperty('thresholdValue', 200);

    // ...and the idempotent startup normaliser removes exactly those two keys,
    // preserving everything else (Req 9.2).
    normalizeWidgetConfigs(sqlite);

    const after = await storedConfig(db, widget.id);
    expect(after).toEqual({ text: 'legacy', fontSize: 12 });
    expect(after).not.toHaveProperty('conversionMode');
    expect(after).not.toHaveProperty('thresholdValue');
  });
});

// ---------------------------------------------------------------------------
// dashboard-thumbnail-invalidation, task 5.2: updateWidget wiring site.
// (downloadWidgetImage / upload-image sites are covered in
// dashboards/service.test.ts with a temp WIDGET_IMAGE_DIR.)
// ---------------------------------------------------------------------------
describe('updateWidget flags dashboard thumbnails stale', () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  async function arrange() {
    const created = createTestDb();
    cleanup = created.cleanup;
    const { db, sqlite } = created;
    const single = await db.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    const mkWidget = (name: string) =>
      createWidget(db, { name, type: 'static_text', config: { text: 'before' } });
    const mkDash = async (name: string, widgetId: number) => {
      const d = await createDashboard(db, {
        name,
        layoutId: single!.id,
        orientation: 'landscape',
      });
      await assignWidgetToSlot(db, d.id, 0, widgetId);
      await db
        .insert(schema.dashboardPreviews)
        .values({ dashboardId: d.id, imageData: Buffer.from([1]), generatedAt: 'x' })
        .onConflictDoNothing();
      return d.id;
    };
    const target = await mkWidget('Target');
    const other = await mkWidget('Other');
    const user = await mkDash('Uses target', target.id);
    const unrelated = await mkDash('Uses other', other.id);
    const unplaced = await mkWidget('Unplaced');
    const staleIds = () =>
      (
        sqlite
          .prepare('SELECT dashboard_id AS id FROM dashboard_previews WHERE stale = 1')
          .all() as { id: number }[]
      ).map((r) => r.id);
    // assignWidgetToSlot may fire-and-forget a preview regen; reset to a known baseline.
    sqlite.prepare('UPDATE dashboard_previews SET stale = 0').run();
    return { db, target, unplaced, user, unrelated, staleIds };
  }

  it('a config edit flags only dashboards placing the widget', async () => {
    const t = await arrange();
    await updateWidget(t.db, t.target.id, { config: { text: 'after' } });
    expect(t.staleIds()).toEqual([t.user]);
  });

  it('name-only, interval-only and no-op config edits flag nothing', async () => {
    const t = await arrange();
    await updateWidget(t.db, t.target.id, { name: 'Renamed' });
    await updateWidget(t.db, t.target.id, { minFetchIntervalSeconds: 600 });
    await updateWidget(t.db, t.target.id, { config: { text: 'before' } });
    expect(t.staleIds()).toEqual([]);
  });

  it('editing an unplaced widget flags nothing', async () => {
    const t = await arrange();
    await updateWidget(t.db, t.unplaced.id, { config: { text: 'after' } });
    expect(t.staleIds()).toEqual([]);
  });
});
