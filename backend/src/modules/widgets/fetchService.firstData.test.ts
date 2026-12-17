import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { fetchWidgetNow, refreshDueWidgets, setWidgetFirstDataListener } from './fetchService.js';
import { getProvider } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';

/**
 * The first-data listener lets the app refresh dashboard thumbnails once a
 * widget that had no stored data gets its first successful fetch.
 */

const CTX: ProviderContext = {
  timezone: 'UTC',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};

describe('first-data listener', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const created = createTestDb();
    db = created.db;
    cleanup = created.cleanup;
  });

  afterEach(() => {
    setWidgetFirstDataListener(null);
    cleanup();
  });

  async function seedWidget(overrides: Partial<typeof schema.widgets.$inferInsert> = {}) {
    const [row] = await db
      .insert(schema.widgets)
      .values({
        name: 'W',
        type: 'weather',
        config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
        minFetchIntervalSeconds: 3600,
        ...overrides,
      })
      .returning();
    return row!;
  }

  async function reload(id: number) {
    return (await db.query.widgets.findFirst({ where: eq(schema.widgets.id, id) }))!;
  }

  it('fires once with the widget id on the first successful fetch', async () => {
    const listener = vi.fn();
    setWidgetFirstDataListener(listener);
    const w = await seedWidget();
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockResolvedValue({ temp: 1 });
    try {
      await refreshDueWidgets(db, [w.id], CTX);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(w.id);

      // The widget now has data: a later fetch must not fire it again.
      await fetchWidgetNow(db, await reload(w.id), CTX);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('fires for a manual "Fetch data now" on a widget without data', async () => {
    const listener = vi.fn();
    setWidgetFirstDataListener(listener);
    const w = await seedWidget();
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockResolvedValue({ temp: 2 });
    try {
      await fetchWidgetNow(db, w, CTX);
      expect(listener).toHaveBeenCalledWith(w.id);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not fire when the widget already had data', async () => {
    const listener = vi.fn();
    setWidgetFirstDataListener(listener);
    const w = await seedWidget({ lastDataJson: JSON.stringify({ old: true }) });
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockResolvedValue({ temp: 3 });
    try {
      await fetchWidgetNow(db, w, CTX);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not fire when the fetch fails', async () => {
    const listener = vi.fn();
    setWidgetFirstDataListener(listener);
    const w = await seedWidget();
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockRejectedValue(new Error('boom'));
    try {
      await refreshDueWidgets(db, [w.id], CTX);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('a throwing listener never fails the fetch', async () => {
    setWidgetFirstDataListener(() => {
      throw new Error('listener bug');
    });
    const w = await seedWidget();
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockResolvedValue({ temp: 4 });
    try {
      await expect(fetchWidgetNow(db, w, CTX)).resolves.toEqual({
        status: 'ok',
        data: { temp: 4 },
      });
      expect((await reload(w.id)).lastFetchStatus).toBe('ok');
    } finally {
      spy.mockRestore();
    }
  });

  it('can be cleared', async () => {
    const listener = vi.fn();
    setWidgetFirstDataListener(listener);
    setWidgetFirstDataListener(null);
    const w = await seedWidget();
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockResolvedValue({ temp: 5 });
    try {
      await fetchWidgetNow(db, w, CTX);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
