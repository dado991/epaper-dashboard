import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { DashboardRenderer } from '../render/dashboardRenderer.js';
import {
  _clearDashboardPreviewInFlight,
  assignWidgetToSlot,
  createDashboard,
  triggerPreviewRegenForWidget,
} from './service.js';

/**
 * When a widget stores its first data, the thumbnails of the dashboards that
 * contain it are regenerated (without any revision bump).
 */

describe('triggerPreviewRegenForWidget', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
    _clearDashboardPreviewInFlight();
  });

  afterEach(() => {
    cleanup();
  });

  function stubRenderer() {
    const renderPreview = vi.fn(async () => Buffer.from([1, 2, 3]));
    const renderer = {
      renderPreview,
      restoreGuard: () => () => true,
    } as unknown as DashboardRenderer;
    return { renderer, renderPreview };
  }

  async function singleLayoutId(): Promise<number> {
    const row = await db.query.layouts.findFirst({
      where: eq(schema.layouts.builtinKey, 'single'),
    });
    return row!.id;
  }

  async function dashboardWith(widgetId: number | null, name: string) {
    const dashboard = await createDashboard(db, {
      name,
      layoutId: await singleLayoutId(),
      orientation: 'landscape',
    });
    if (widgetId !== null) await assignWidgetToSlot(db, dashboard.id, 0, widgetId);
    return dashboard;
  }

  async function widget(name: string) {
    const [row] = await db
      .insert(schema.widgets)
      .values({ name, type: 'static_text', config: JSON.stringify({ text: name }) })
      .returning();
    return row!;
  }

  async function revisionOf(dashboardId: number): Promise<number> {
    const row = await db.query.dashboards.findFirst({
      where: eq(schema.dashboards.id, dashboardId),
    });
    return row!.revision;
  }

  it('regenerates every dashboard that contains the widget, and only those', async () => {
    const w = await widget('shared');
    const other = await widget('other');
    const d1 = await dashboardWith(w.id, 'one');
    const d2 = await dashboardWith(w.id, 'two');
    const unrelated = await dashboardWith(other.id, 'unrelated');
    const empty = await dashboardWith(null, 'empty');
    const { renderer, renderPreview } = stubRenderer();

    triggerPreviewRegenForWidget(db, w.id, renderer);
    await vi.waitFor(() => expect(renderPreview).toHaveBeenCalledTimes(2));

    const rendered = renderPreview.mock.calls.map((c) => (c as unknown as [number])[0]);
    expect(new Set(rendered)).toEqual(new Set([d1.id, d2.id]));
    expect(rendered).not.toContain(unrelated.id);
    expect(rendered).not.toContain(empty.id);
  });

  it('writes the thumbnail row and does not bump the revision', async () => {
    const w = await widget('w');
    const d = await dashboardWith(w.id, 'd');
    const before = await revisionOf(d.id);
    const { renderer, renderPreview } = stubRenderer();

    triggerPreviewRegenForWidget(db, w.id, renderer);
    await vi.waitFor(() => expect(renderPreview).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => {
      const row = await db.query.dashboardPreviews.findFirst({
        where: eq(schema.dashboardPreviews.dashboardId, d.id),
      });
      expect(row).toBeDefined();
    });

    expect(await revisionOf(d.id)).toBe(before);
  });

  it('does nothing for a widget that is in no dashboard', async () => {
    const lonely = await widget('lonely');
    const { renderer, renderPreview } = stubRenderer();
    triggerPreviewRegenForWidget(db, lonely.id, renderer);
    await new Promise((r) => setTimeout(r, 50));
    expect(renderPreview).not.toHaveBeenCalled();
  });
});
