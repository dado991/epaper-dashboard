/**
 * Unit tests for the widgets fetch step (`fetchService.ts`).
 *
 * Focused coverage for Task 2.3:
 * - `isWidgetFetchDue` — the due-check migrated from the renderer's old
 *   `isWidgetDue`, now backoff- and `lastSuccessAt`-aware (Req 3.3).
 * - `backoffMs` — the retry-delay formula (Req 4.5).
 * - `refreshDueWidgets` — success/failure bookkeeping, backoff, events, and the
 *   "only remote, only due" gate (Req 4.1, 4.4–4.6).
 * - `fetchWidgetNow` — manual refresh bypasses floor and backoff, refuses
 *   static/computed (Req 3.8).
 *
 * The comprehensive property tests (concurrency cap, timeout, boundary
 * equality) live in Task 2.8; this keeps a representative set green here.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import { WidgetNotRefreshableError } from './service.js';
import {
  backoffMs,
  fetchWidgetNow,
  isWidgetFetchDue,
  refreshDueWidgets,
  type WidgetRow,
} from './fetchService.js';

const CTX: ProviderContext = {
  timezone: 'UTC',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};

/** Builds a widget row with sensible defaults; override per-case. */
function row(overrides: Partial<WidgetRow> = {}): WidgetRow {
  return {
    id: 1,
    name: 'W',
    type: 'weather',
    config: '{}',
    minFetchIntervalSeconds: 3600,
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    lastSuccessAt: null,
    nextRetryAt: null,
    fetchErrorCount: 0,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// isWidgetFetchDue
// ---------------------------------------------------------------------------

describe('isWidgetFetchDue', () => {
  const now = new Date('2024-01-01T12:00:00.000Z');

  it('is due when a remote widget has never succeeded', () => {
    expect(isWidgetFetchDue(row({ lastSuccessAt: null }), now)).toBe(true);
  });

  it('is due when lastSuccessAt is an invalid timestamp', () => {
    expect(isWidgetFetchDue(row({ lastSuccessAt: 'not-a-date' }), now)).toBe(true);
  });

  it('is due when now − lastSuccessAt ≥ interval', () => {
    const twoHoursAgo = new Date(now.getTime() - 2 * 3600_000).toISOString();
    expect(isWidgetFetchDue(row({ lastSuccessAt: twoHoursAgo }), now)).toBe(true);
  });

  it('is due exactly at the interval boundary', () => {
    const oneHourAgo = new Date(now.getTime() - 3600_000).toISOString();
    expect(isWidgetFetchDue(row({ lastSuccessAt: oneHourAgo }), now)).toBe(true);
  });

  it('is not due when now − lastSuccessAt < interval', () => {
    const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
    expect(isWidgetFetchDue(row({ lastSuccessAt: fiveMinAgo }), now)).toBe(false);
  });

  it('is due on every render when interval is 0 (no limit)', () => {
    const justNow = now.toISOString();
    expect(
      isWidgetFetchDue(row({ minFetchIntervalSeconds: 0, lastSuccessAt: justNow }), now),
    ).toBe(true);
  });

  it('is not due while a Fetch_Backoff is pending (now < nextRetryAt)', () => {
    const future = new Date(now.getTime() + 60_000).toISOString();
    // Never succeeded (would otherwise be due) but backoff suppresses it.
    expect(isWidgetFetchDue(row({ lastSuccessAt: null, nextRetryAt: future }), now)).toBe(false);
  });

  it('is due once the backoff elapses (now ≥ nextRetryAt)', () => {
    const past = new Date(now.getTime() - 1_000).toISOString();
    expect(isWidgetFetchDue(row({ lastSuccessAt: null, nextRetryAt: past }), now)).toBe(true);
  });

  it('is never due for static widgets regardless of interval/timestamps', () => {
    expect(
      isWidgetFetchDue(
        row({ type: 'static_text', config: '{}', lastSuccessAt: null }),
        now,
      ),
    ).toBe(false);
    expect(
      isWidgetFetchDue(
        row({
          type: 'static_image',
          config: JSON.stringify({ imageSourceMode: 'upload' }),
          lastSuccessAt: null,
        }),
        now,
      ),
    ).toBe(false);
  });

  it('is never due for computed widgets', () => {
    expect(
      isWidgetFetchDue(row({ type: 'datetime', config: '{}', lastSuccessAt: null }), now),
    ).toBe(false);
  });

  it('treats url-mode static_image as remote (due when never succeeded)', () => {
    expect(
      isWidgetFetchDue(
        row({
          type: 'static_image',
          config: JSON.stringify({ imageSourceMode: 'url', sourceUrl: 'http://x/i.png' }),
          lastSuccessAt: null,
        }),
        now,
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// backoffMs
// ---------------------------------------------------------------------------

describe('backoffMs', () => {
  it('follows min(60 s × 2^(n−1), 30 min)', () => {
    expect(backoffMs(1)).toBe(60_000); // 60 s
    expect(backoffMs(2)).toBe(120_000); // 2 min
    expect(backoffMs(3)).toBe(240_000); // 4 min
    expect(backoffMs(4)).toBe(480_000); // 8 min
    expect(backoffMs(5)).toBe(960_000); // 16 min
    expect(backoffMs(6)).toBe(30 * 60_000); // capped at 30 min
    expect(backoffMs(50)).toBe(30 * 60_000); // stays capped, no overflow
  });

  it('clamps a zero/negative count to the first-failure delay', () => {
    expect(backoffMs(0)).toBe(60_000);
  });
});

// ---------------------------------------------------------------------------
// refreshDueWidgets + fetchWidgetNow (DB-backed)
// ---------------------------------------------------------------------------

describe('refreshDueWidgets', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  async function seedWidget(overrides: Partial<typeof schema.widgets.$inferInsert> = {}) {
    const [r] = await db
      .insert(schema.widgets)
      .values({
        name: 'W',
        type: 'weather',
        config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
        minFetchIntervalSeconds: 3600,
        ...overrides,
      })
      .returning();
    return r!;
  }

  it('on success stores data and clears backoff (Req 4.4)', async () => {
    const w = await seedWidget({ fetchErrorCount: 2, nextRetryAt: new Date().toISOString() });
    const provider = getProvider('weather')!;
    const spy = vi.spyOn(provider, 'fetch').mockResolvedValue({ temp: 21 });
    try {
      await refreshDueWidgets(db, [w.id], CTX);
      const after = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, w.id) });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(after!.lastDataJson).toBe(JSON.stringify({ temp: 21 }));
      expect(after!.lastFetchStatus).toBe('ok');
      expect(after!.lastSuccessAt).not.toBeNull();
      expect(after!.lastFetchedAt).toBe(after!.lastSuccessAt);
      expect(after!.fetchErrorCount).toBe(0);
      expect(after!.nextRetryAt).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('on failure keeps prior data/success and sets backoff (Req 4.5)', async () => {
    const prevSuccess = new Date('2024-01-01T00:00:00.000Z').toISOString();
    const w = await seedWidget({
      lastDataJson: JSON.stringify({ old: true }),
      lastSuccessAt: prevSuccess,
      lastFetchStatus: 'ok',
      fetchErrorCount: 0,
      // Not in backoff and stale, so it is due.
      minFetchIntervalSeconds: 60,
    });
    const provider = getProvider('weather')!;
    const spy = vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('boom'));
    try {
      await refreshDueWidgets(db, [w.id], CTX);
      const after = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, w.id) });
      expect(after!.lastDataJson).toBe(JSON.stringify({ old: true }));
      expect(after!.lastSuccessAt).toBe(prevSuccess);
      expect(after!.lastFetchStatus).toBe('error');
      expect(after!.lastFetchedAt).not.toBeNull();
      expect(after!.fetchErrorCount).toBe(1);
      expect(after!.nextRetryAt).not.toBeNull();
      // Retry ≈ 60 s after the attempt.
      const delay =
        new Date(after!.nextRetryAt!).getTime() - new Date(after!.lastFetchedAt!).getTime();
      expect(delay).toBe(60_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('a timeout counts as a failure (Req 4.3)', async () => {
    const w = await seedWidget({ lastSuccessAt: null });
    const provider = getProvider('weather')!;
    // Never resolves — the timeout must win and record a failure.
    const spy = vi.spyOn(provider, 'fetch').mockImplementation(() => new Promise(() => {}));
    try {
      await refreshDueWidgets(db, [w.id], CTX, { timeoutMs: 10 });
      const after = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, w.id) });
      expect(after!.lastFetchStatus).toBe('error');
      expect(after!.fetchErrorCount).toBe(1);
      expect(after!.nextRetryAt).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('skips widgets that are not due (recent success within floor)', async () => {
    const w = await seedWidget({
      lastSuccessAt: new Date().toISOString(),
      minFetchIntervalSeconds: 3600,
    });
    const provider = getProvider('weather')!;
    const spy = vi.spyOn(provider, 'fetch').mockResolvedValue({ temp: 1 });
    try {
      await refreshDueWidgets(db, [w.id], CTX);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('never fetches static or computed widgets (Req 4.1)', async () => {
    const staticW = await seedWidget({
      type: 'static_text',
      config: JSON.stringify({ text: 'hi' }),
      minFetchIntervalSeconds: 0,
    });
    const computedW = await seedWidget({
      type: 'datetime',
      config: JSON.stringify({ format: 'HH:mm' }),
      minFetchIntervalSeconds: 0,
    });
    const sText = vi.spyOn(getProvider('static_text')!, 'fetch');
    const sDate = vi.spyOn(getProvider('datetime')!, 'fetch');
    try {
      await refreshDueWidgets(db, [staticW.id, computedW.id], CTX);
      expect(sText).not.toHaveBeenCalled();
      expect(sDate).not.toHaveBeenCalled();
    } finally {
      sText.mockRestore();
      sDate.mockRestore();
    }
  });

  it('is a no-op for an empty id list', async () => {
    await expect(refreshDueWidgets(db, [], CTX)).resolves.toBeUndefined();
  });
});

describe('fetchWidgetNow', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  async function seedWidget(overrides: Partial<typeof schema.widgets.$inferInsert> = {}) {
    const [r] = await db
      .insert(schema.widgets)
      .values({
        name: 'W',
        type: 'weather',
        config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
        minFetchIntervalSeconds: 3600,
        ...overrides,
      })
      .returning();
    return r!;
  }

  it('fetches even when not due and inside a pending backoff (Req 3.8)', async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    const w = await seedWidget({
      lastSuccessAt: new Date().toISOString(), // within floor → not due
      nextRetryAt: future, // backoff pending
      fetchErrorCount: 3,
    });
    const provider = getProvider('weather')!;
    const spy = vi.spyOn(provider, 'fetch').mockResolvedValue({ temp: 7 });
    try {
      const outcome = await fetchWidgetNow(db, w, CTX);
      expect(outcome).toEqual({ status: 'ok', data: { temp: 7 } });
      expect(spy).toHaveBeenCalledTimes(1);
      const after = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, w.id) });
      expect(after!.lastFetchStatus).toBe('ok');
      expect(after!.fetchErrorCount).toBe(0);
      expect(after!.nextRetryAt).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('rethrows and records failure, preserving prior data (Req 4.5)', async () => {
    const prevSuccess = new Date('2024-01-01T00:00:00.000Z').toISOString();
    const w = await seedWidget({
      lastDataJson: JSON.stringify({ old: true }),
      lastSuccessAt: prevSuccess,
      fetchErrorCount: 1,
    });
    const provider = getProvider('weather')!;
    const spy = vi.spyOn(provider, 'fetch').mockRejectedValue(new Error('nope'));
    try {
      await expect(fetchWidgetNow(db, w, CTX)).rejects.toThrow('nope');
      const after = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, w.id) });
      expect(after!.lastDataJson).toBe(JSON.stringify({ old: true }));
      expect(after!.lastSuccessAt).toBe(prevSuccess);
      expect(after!.lastFetchStatus).toBe('error');
      expect(after!.fetchErrorCount).toBe(2);
      expect(after!.nextRetryAt).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses static widgets with WidgetNotRefreshableError (Req 3.8)', async () => {
    const w = await seedWidget({ type: 'static_text', config: JSON.stringify({ text: 'x' }) });
    await expect(fetchWidgetNow(db, w, CTX)).rejects.toBeInstanceOf(WidgetNotRefreshableError);
  });

  it('refuses computed widgets with WidgetNotRefreshableError (Req 3.8)', async () => {
    const w = await seedWidget({ type: 'datetime', config: JSON.stringify({ format: 'HH:mm' }) });
    await expect(fetchWidgetNow(db, w, CTX)).rejects.toBeInstanceOf(WidgetNotRefreshableError);
  });
});
