import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { createDashboard, assignWidgetToSlot } from '../dashboards/service.js';
import { createWidget, deleteWidget, WidgetInUseError, WidgetNotFoundError } from './service.js';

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
