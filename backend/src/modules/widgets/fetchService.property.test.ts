/**
 * Property-based (fast-check) coverage for the widgets fetch step — Task 2.8.
 *
 * The focused example tests in `fetchService.test.ts` pin down representative
 * cases; this file asserts the universal properties across arbitrary inputs:
 *
 * - `isWidgetFetchDue` (Req 3.3): the due predicate holds for every
 *   combination of (minFetchIntervalSeconds, lastSuccessAt, nextRetryAt, now),
 *   including the boundary where `now − lastSuccessAt == floor` is due; and
 *   static/computed widgets are NEVER due regardless of inputs.
 * - `backoffMs` (Req 4.5): `min(60 s·2^(n−1), 30 min)` for every n ≥ 1, with
 *   the 30-min cap and no overflow for very large n.
 * - `refreshDueWidgets` concurrency cap (Req 4.2): peak in-flight fetches never
 *   exceed the cap and every due widget is eventually fetched.
 * - timeout (Req 4.3): a never-resolving fetch is a failure after the timeout
 *   and a late result is discarded (does not flip the status back to ok).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import {
  backoffMs,
  DEFAULT_FETCH_CONCURRENCY,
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

const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;

/** Builds a remote (weather) widget row with sensible defaults. */
function remoteRow(overrides: Partial<WidgetRow> = {}): WidgetRow {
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

/**
 * The reference specification of {@link isWidgetFetchDue} for a REMOTE widget,
 * expressed independently from the implementation (Req 3.3). A remote widget is
 * due WHEN (floor 0 OR never succeeded OR now − lastSuccessAt ≥ floor) AND no
 * backoff is pending.
 */
function expectedRemoteDue(
  minFetchIntervalSeconds: number,
  lastSuccessMs: number | null,
  nextRetryMs: number | null,
  nowMs: number,
): boolean {
  const backoffPending = nextRetryMs !== null && nowMs < nextRetryMs;
  if (backoffPending) return false;

  if (minFetchIntervalSeconds === 0) return true;
  if (lastSuccessMs === null) return true;
  return nowMs - lastSuccessMs >= minFetchIntervalSeconds * 1000;
}

// ---------------------------------------------------------------------------
// isWidgetFetchDue — property tests (Req 3.3)
// ---------------------------------------------------------------------------

describe('isWidgetFetchDue (property, Req 3.3)', () => {
  // A fixed reference "now"; offsets below are relative to it so the generated
  // timestamps are valid ISO strings and never NaN.
  const NOW_MS = Date.UTC(2024, 0, 1, 12, 0, 0);

  it('matches the due specification for arbitrary remote-widget inputs', () => {
    fc.assert(
      fc.property(
        // 0 (no limit) through 24h, in whole seconds.
        fc.integer({ min: 0, max: 86_400 }),
        // lastSuccessAt offset from now, or null (never succeeded).
        fc.option(fc.integer({ min: -7 * 86_400, max: 7 * 86_400 }), { nil: null }),
        // nextRetryAt offset from now, or null (no backoff).
        fc.option(fc.integer({ min: -86_400, max: 86_400 }), { nil: null }),
        (floorSeconds, lastSuccessOffsetS, nextRetryOffsetS) => {
          const now = new Date(NOW_MS);
          const lastSuccessMs =
            lastSuccessOffsetS === null ? null : NOW_MS + lastSuccessOffsetS * 1000;
          const nextRetryMs = nextRetryOffsetS === null ? null : NOW_MS + nextRetryOffsetS * 1000;

          const w = remoteRow({
            minFetchIntervalSeconds: floorSeconds,
            lastSuccessAt: lastSuccessMs === null ? null : new Date(lastSuccessMs).toISOString(),
            nextRetryAt: nextRetryMs === null ? null : new Date(nextRetryMs).toISOString(),
          });

          const actual = isWidgetFetchDue(w, now);
          const expected = expectedRemoteDue(floorSeconds, lastSuccessMs, nextRetryMs, NOW_MS);
          expect(actual).toBe(expected);
        },
      ),
      { numRuns: 500 },
    );
  });

  it('is due exactly at the boundary now − lastSuccessAt == floor (no backoff)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 86_400 }), (floorSeconds) => {
        const now = new Date(NOW_MS);
        const lastSuccess = new Date(NOW_MS - floorSeconds * 1000).toISOString();
        const w = remoteRow({ minFetchIntervalSeconds: floorSeconds, lastSuccessAt: lastSuccess });
        // Equality is inclusive: elapsed == floor is due.
        expect(isWidgetFetchDue(w, now)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it('is NOT due one millisecond before the boundary (no backoff)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 86_400 }), (floorSeconds) => {
        const now = new Date(NOW_MS);
        // 1 ms short of the floor.
        const lastSuccess = new Date(NOW_MS - (floorSeconds * 1000 - 1)).toISOString();
        const w = remoteRow({ minFetchIntervalSeconds: floorSeconds, lastSuccessAt: lastSuccess });
        expect(isWidgetFetchDue(w, now)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  it('a pending backoff suppresses the fetch even when the floor would allow it', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 86_400 }),
        // Strictly-future retry time → backoff pending.
        fc.integer({ min: 1, max: 86_400 }),
        (floorSeconds, retryAheadS) => {
          const now = new Date(NOW_MS);
          const w = remoteRow({
            minFetchIntervalSeconds: floorSeconds,
            lastSuccessAt: null, // would otherwise be due
            nextRetryAt: new Date(NOW_MS + retryAheadS * 1000).toISOString(),
          });
          expect(isWidgetFetchDue(w, now)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('is never due for static or computed widgets regardless of inputs', () => {
    const staticTypes = [
      { type: 'static_text', config: '{}' },
      { type: 'static_image', config: JSON.stringify({ imageSourceMode: 'upload', src: 'x.png' }) },
    ];
    const computedTypes = [
      { type: 'datetime', config: '{}' },
      { type: 'countdown', config: JSON.stringify({ targetDate: '2030-01-01' }) },
      { type: 'world_clocks', config: JSON.stringify({ zones: [] }) },
    ];
    const nonRemote = [...staticTypes, ...computedTypes];

    fc.assert(
      fc.property(
        fc.constantFrom(...nonRemote),
        fc.integer({ min: 0, max: 86_400 }),
        fc.option(fc.integer({ min: -7 * 86_400, max: 7 * 86_400 }), { nil: null }),
        fc.option(fc.integer({ min: -86_400, max: 86_400 }), { nil: null }),
        (kind, floorSeconds, lastSuccessOffsetS, nextRetryOffsetS) => {
          const now = new Date(NOW_MS);
          const w = remoteRow({
            type: kind.type,
            config: kind.config,
            minFetchIntervalSeconds: floorSeconds,
            lastSuccessAt:
              lastSuccessOffsetS === null
                ? null
                : new Date(NOW_MS + lastSuccessOffsetS * 1000).toISOString(),
            nextRetryAt:
              nextRetryOffsetS === null
                ? null
                : new Date(NOW_MS + nextRetryOffsetS * 1000).toISOString(),
          });
          expect(isWidgetFetchDue(w, now)).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('url-mode static_image is always treated as remote (follows the due spec)', () => {
    const NOW = new Date(NOW_MS);
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 86_400 }),
        fc.option(fc.integer({ min: -7 * 86_400, max: 7 * 86_400 }), { nil: null }),
        (floorSeconds, lastSuccessOffsetS) => {
          const lastSuccessMs =
            lastSuccessOffsetS === null ? null : NOW_MS + lastSuccessOffsetS * 1000;
          const w = remoteRow({
            type: 'static_image',
            config: JSON.stringify({ imageSourceMode: 'url', sourceUrl: 'http://x/i.png' }),
            minFetchIntervalSeconds: floorSeconds,
            lastSuccessAt: lastSuccessMs === null ? null : new Date(lastSuccessMs).toISOString(),
          });
          expect(isWidgetFetchDue(w, NOW)).toBe(
            expectedRemoteDue(floorSeconds, lastSuccessMs, null, NOW_MS),
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------------------
// backoffMs — property tests (Req 4.5)
// ---------------------------------------------------------------------------

describe('backoffMs (property, Req 4.5)', () => {
  it('equals min(60 s·2^(n−1), 30 min) for every n ≥ 1 and never overflows', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1_000_000 }), (n) => {
        const result = backoffMs(n);
        // Reference computed with BigInt to avoid float overflow at huge n.
        const uncapped =
          n - 1 >= 60 ? Number.POSITIVE_INFINITY : BACKOFF_BASE_MS * 2 ** (n - 1);
        const expected = Math.min(uncapped, BACKOFF_MAX_MS);
        expect(result).toBe(expected);
        // Always a finite value within [base, cap].
        expect(Number.isFinite(result)).toBe(true);
        expect(result).toBeGreaterThanOrEqual(BACKOFF_BASE_MS);
        expect(result).toBeLessThanOrEqual(BACKOFF_MAX_MS);
      }),
      { numRuns: 500 },
    );
  });

  it('is monotonically non-decreasing in the failure count', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), (n) => {
        expect(backoffMs(n + 1)).toBeGreaterThanOrEqual(backoffMs(n));
      }),
      { numRuns: 200 },
    );
  });

  it('reaches and stays at the 30-min cap for all n ≥ 6', () => {
    fc.assert(
      fc.property(fc.integer({ min: 6, max: 10_000 }), (n) => {
        expect(backoffMs(n)).toBe(BACKOFF_MAX_MS);
      }),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// refreshDueWidgets — concurrency cap + timeout (Req 4.2, 4.3)
// ---------------------------------------------------------------------------

describe('refreshDueWidgets concurrency + timeout (Req 4.2, 4.3)', () => {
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

  async function seedDueRemoteWidgets(count: number): Promise<number[]> {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      const [r] = await db
        .insert(schema.widgets)
        .values({
          name: `W${i}`,
          type: 'weather',
          config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
          // Never fetched → always due, no backoff.
          minFetchIntervalSeconds: 0,
          lastSuccessAt: null,
        })
        .returning();
      ids.push(r!.id);
    }
    return ids;
  }

  /**
   * A controllable fetch spy: each call increments an in-flight counter,
   * records the running peak, and resolves only when the test releases it. This
   * lets us hold many fetches open at once and observe the true peak
   * concurrency the pool allows.
   */
  function makeDeferredFetchSpy() {
    let inFlight = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const started: Array<() => void> = [];
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          inFlight++;
          if (inFlight > peak) peak = inFlight;
          // Signal that this fetch has started (for the test to wait on).
          const s = started.shift();
          if (s) s();
          releases.push(() => {
            inFlight--;
            resolve({ ok: true });
          });
        }),
    );
    return {
      spy,
      get peak() {
        return peak;
      },
      get inFlight() {
        return inFlight;
      },
      releaseAll() {
        while (releases.length > 0) releases.shift()!();
      },
      releaseOne() {
        releases.shift()?.();
      },
    };
  }

  it('never runs more than the concurrency cap in flight and fetches every due widget', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 5, max: 12 }), async (count) => {
        // Fresh DB per run so widget ids and state do not leak between runs.
        const testDb = createTestDb();
        const localDb = testDb.db;
        const ids: number[] = [];
        for (let i = 0; i < count; i++) {
          const [r] = await localDb
            .insert(schema.widgets)
            .values({
              name: `W${i}`,
              type: 'weather',
              config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
              minFetchIntervalSeconds: 0,
              lastSuccessAt: null,
            })
            .returning();
          ids.push(r!.id);
        }

        let inFlight = 0;
        let peak = 0;
        const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockImplementation(
          () =>
            new Promise<unknown>((resolve) => {
              inFlight++;
              if (inFlight > peak) peak = inFlight;
              // Yield to let the pool fill up before any fetch settles, so the
              // peak reflects the real cap rather than serialised completion.
              setTimeout(() => {
                inFlight--;
                resolve({ ok: true });
              }, 5);
            }),
        );
        try {
          await refreshDueWidgets(localDb, ids, CTX, { concurrency: DEFAULT_FETCH_CONCURRENCY });
          expect(peak).toBeLessThanOrEqual(DEFAULT_FETCH_CONCURRENCY);
          // Every due widget was fetched exactly once.
          expect(spy).toHaveBeenCalledTimes(count);
          for (const id of ids) {
            const after = await localDb.query.widgets.findFirst({
              where: eq(schema.widgets.id, id),
            });
            expect(after!.lastFetchStatus).toBe('ok');
          }
        } finally {
          spy.mockRestore();
          testDb.cleanup();
        }
      }),
      { numRuns: 8 },
    );
  });

  it('holds the peak at exactly the cap when more widgets than the cap are due', async () => {
    const ids = await seedDueRemoteWidgets(10);
    const ctrl = makeDeferredFetchSpy();
    try {
      const done = refreshDueWidgets(db, ids, CTX, { concurrency: DEFAULT_FETCH_CONCURRENCY });
      // Let the pool spin up its workers and fill all slots.
      await vi.waitFor(() => {
        expect(ctrl.inFlight).toBe(DEFAULT_FETCH_CONCURRENCY);
      });
      // While the first wave is held open, no more than the cap are in flight.
      expect(ctrl.peak).toBe(DEFAULT_FETCH_CONCURRENCY);
      // Release everything so the batch can drain.
      let guard = 0;
      while (ctrl.inFlight > 0 && guard++ < 100) {
        ctrl.releaseAll();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 1));
      }
      await done;
      expect(ctrl.spy).toHaveBeenCalledTimes(10);
      expect(ctrl.peak).toBe(DEFAULT_FETCH_CONCURRENCY);
    } finally {
      ctrl.releaseAll();
      ctrl.spy.mockRestore();
    }
  });

  it('respects a custom (smaller) concurrency cap', async () => {
    const ids = await seedDueRemoteWidgets(6);
    const ctrl = makeDeferredFetchSpy();
    try {
      const done = refreshDueWidgets(db, ids, CTX, { concurrency: 2 });
      await vi.waitFor(() => {
        expect(ctrl.inFlight).toBe(2);
      });
      expect(ctrl.peak).toBe(2);
      let guard = 0;
      while (ctrl.inFlight > 0 && guard++ < 100) {
        ctrl.releaseAll();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 1));
      }
      await done;
      expect(ctrl.peak).toBe(2);
      expect(ctrl.spy).toHaveBeenCalledTimes(6);
    } finally {
      ctrl.releaseAll();
      ctrl.spy.mockRestore();
    }
  });

  it('a never-resolving fetch fails after the timeout and a late result is discarded (Req 4.3)', async () => {
    const [row] = await db
      .insert(schema.widgets)
      .values({
        name: 'slow',
        type: 'weather',
        config: JSON.stringify({ provider: 'openweathermap', lat: 0, lon: 0 }),
        minFetchIntervalSeconds: 0,
        lastSuccessAt: null,
      })
      .returning();

    // Capture the resolver so we can deliver a LATE result after the timeout.
    let resolveLate: ((v: unknown) => void) | undefined;
    const spy = vi.spyOn(getProvider('weather')!, 'fetch').mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          resolveLate = resolve;
        }),
    );
    try {
      await refreshDueWidgets(db, [row!.id], CTX, { timeoutMs: 10 });

      const afterTimeout = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, row!.id),
      });
      // The timeout counted as a failure.
      expect(afterTimeout!.lastFetchStatus).toBe('error');
      expect(afterTimeout!.fetchErrorCount).toBe(1);
      expect(afterTimeout!.nextRetryAt).not.toBeNull();
      expect(afterTimeout!.lastSuccessAt).toBeNull();

      // The provider finally resolves AFTER the timeout already fired.
      resolveLate?.({ temp: 99 });
      // Give any (incorrect) late-write a chance to run.
      await new Promise((r) => setTimeout(r, 20));

      const afterLate = await db.query.widgets.findFirst({
        where: eq(schema.widgets.id, row!.id),
      });
      // The late result must be discarded — status stays error, no data written.
      expect(afterLate!.lastFetchStatus).toBe('error');
      expect(afterLate!.lastDataJson).toBeNull();
      expect(afterLate!.lastSuccessAt).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});
