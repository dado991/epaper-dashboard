import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { EventPruneJob } from './pruneJob.js';
import { DEFAULT_RETENTION_HOURS } from './retention.js';

/**
 * Integration/smoke tests for the periodic event prune job (Req 8.2, 8.3, 8.4).
 *
 * Each test drives a single deterministic prune via the awaitable `runOnce()`,
 * seeding events directly with explicit `createdAt` ISO timestamps relative to
 * "now" so the cutoff (`now - retentionHours`) is exercised precisely. The
 * lifecycle test asserts registration via `isRunning` without waiting for a
 * real cron tick.
 */

const MS_PER_HOUR = 3_600_000;

/** ISO timestamp `hours` hours before now. */
function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * MS_PER_HOUR).toISOString();
}

/** Seeds the single settings row with a given retention window. */
async function seedSettings(db: DbClient, eventRetentionHours: number): Promise<void> {
  await db.insert(schema.settings).values({
    id: 1,
    adminUsername: 'admin',
    adminPasswordHash: 'fakehash',
    timezone: 'UTC',
    unitSystem: 'metric',
    eventRetentionHours,
  });
}

/** Inserts a trace event with an explicit createdAt, returning its id. */
async function seedEvent(db: DbClient, createdAt: string, description: string): Promise<number> {
  const [row] = await db
    .insert(schema.events)
    .values({ eventType: 'device-registered', createdAt, description })
    .returning({ id: schema.events.id });
  if (!row) throw new Error('failed to seed event');
  return row.id;
}

/** All event ids currently in the table. */
async function allEventIds(db: DbClient): Promise<number[]> {
  const rows = await db.select({ id: schema.events.id }).from(schema.events);
  return rows.map((r) => r.id);
}

describe('EventPruneJob', () => {
  let ctx: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    ctx = createTestDb();
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('runOnce() prunes stale events and retains in-window events using the current retention setting (Req 8.4)', async () => {
    await seedSettings(ctx.db, 24);

    // Stale (older than 24h) — should be pruned.
    const stale1 = await seedEvent(ctx.db, hoursAgo(25), 'stale 1');
    const stale2 = await seedEvent(ctx.db, hoursAgo(48), 'stale 2');
    // In-window (within 24h) — should be retained.
    const fresh1 = await seedEvent(ctx.db, hoursAgo(1), 'fresh 1');
    const fresh2 = await seedEvent(ctx.db, hoursAgo(23), 'fresh 2');

    const job = new EventPruneJob({ db: ctx.db });
    const deleted = await job.runOnce();

    expect(deleted).toBe(2);

    const remaining = await allEventIds(ctx.db);
    expect(remaining).not.toContain(stale1);
    expect(remaining).not.toContain(stale2);
    expect(remaining).toEqual(expect.arrayContaining([fresh1, fresh2]));
    expect(remaining).toHaveLength(2);
  });

  it('falls back to DEFAULT_RETENTION_HOURS when there is no settings row', async () => {
    // No settings row seeded — runOnce should use the 72h default.
    expect(DEFAULT_RETENTION_HOURS).toBe(72);

    const stale = await seedEvent(ctx.db, hoursAgo(73), 'stale');
    const fresh = await seedEvent(ctx.db, hoursAgo(71), 'fresh');

    const job = new EventPruneJob({ db: ctx.db });
    const deleted = await job.runOnce();

    expect(deleted).toBe(1);

    const remaining = await allEventIds(ctx.db);
    expect(remaining).not.toContain(stale);
    expect(remaining).toEqual([fresh]);
  });

  it('reads the retention setting fresh on every run (Req 8.2)', async () => {
    // Retention 168h: a 100h-old event is in-window and retained.
    await seedSettings(ctx.db, 168);
    const aged = await seedEvent(ctx.db, hoursAgo(100), 'aged 100h');

    const job = new EventPruneJob({ db: ctx.db });

    const firstDeleted = await job.runOnce();
    expect(firstDeleted).toBe(0);
    expect(await allEventIds(ctx.db)).toEqual([aged]);

    // Tighten retention to 24h; the same 100h event is now stale.
    await ctx.db
      .update(schema.settings)
      .set({ eventRetentionHours: 24 })
      .where(eq(schema.settings.id, 1));

    const secondDeleted = await job.runOnce();
    expect(secondDeleted).toBe(1);
    expect(await allEventIds(ctx.db)).toEqual([]);
  });

  it('start() registers the cron task and stop() disposes it (Req 8.3)', () => {
    const job = new EventPruneJob({ db: ctx.db });

    try {
      expect(job.isRunning).toBe(false);

      job.start();
      expect(job.isRunning).toBe(true);

      // start() is idempotent — a second call is a no-op and stays running.
      job.start();
      expect(job.isRunning).toBe(true);

      job.stop();
      expect(job.isRunning).toBe(false);
    } finally {
      // Ensure no timer leaks even if an assertion above fails.
      job.stop();
    }
  });
});
