/**
 * Unit tests for the render snapshot (Requirements 2.1, 2.2, 2.3, 2.4).
 *
 * Covers:
 * - Slot data gathering per Data_Policy: static → provider.fetch (config-only),
 *   remote → stored lastDataJson, computed → provider.fetch computed now.
 * - Computed data is fresh per build and is NOT persisted to lastDataJson, and
 *   no widget-fetch events are recorded (Req 2.1, 2.2).
 * - A failing computed widget leaves its slot data null (provider renders its
 *   own fallback) and the rest of the dashboard still renders (Req 2.4).
 * - Token store: 128-bit random token, 60 s TTL, single-use (deleted on read),
 *   unknown / expired → null.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { ProviderContext } from '../widgets/providers/types.js';
import {
  SNAPSHOT_TTL_MS,
  buildRenderSnapshot,
  registerSnapshot,
  takeSnapshot,
  type RenderSnapshot,
} from './renderSnapshot.js';

const CTX: ProviderContext = {
  timezone: 'UTC',
  unitSystem: 'metric',
  language: 'en',
  locale: 'en',
};

async function seedDashboard(db: DbClient) {
  const layout = await db.query.layouts.findFirst({
    where: eq(schema.layouts.builtinKey, 'single'),
  });
  const [row] = await db
    .insert(schema.dashboards)
    .values({ name: 'Snap Dashboard', layoutId: layout!.id, orientation: 'landscape' })
    .returning();
  return row!;
}

async function seedWidget(db: DbClient, overrides: Partial<typeof schema.widgets.$inferInsert>) {
  const [row] = await db
    .insert(schema.widgets)
    .values({
      name: 'W',
      type: 'static_text',
      config: '{}',
      minFetchIntervalSeconds: 3600,
      ...overrides,
    })
    .returning();
  return row!;
}

async function assign(db: DbClient, dashboardId: number, widgetId: number, slotIndex = 0) {
  await db.insert(schema.dashboardWidgets).values({ dashboardId, widgetId, slotIndex });
}

function sample(size = { width: 800, height: 480 }) {
  return size;
}

describe('buildRenderSnapshot — slot data per policy', () => {
  let ctx: ReturnType<typeof createTestDb>;
  let db: DbClient;

  beforeEach(() => {
    ctx = createTestDb();
    db = ctx.db;
  });
  afterEach(() => ctx.cleanup());

  it('static widget → data comes from provider.fetch (config only)', async () => {
    const dash = await seedDashboard(db);
    const w = await seedWidget(db, {
      type: 'static_text',
      config: JSON.stringify({ text: 'hello world' }),
    });
    await assign(db, dash.id, w.id);

    const res = await buildRenderSnapshot(db, dash.id, sample(), CTX);
    expect(res.snapshot).not.toBeNull();
    const slot = res.snapshot!.slots[0]!;
    expect(slot.widgetType).toBe('static_text');
    expect(slot.data).toEqual({ text: 'hello world' });
  });

  it('remote widget → data comes from stored lastDataJson (not fetched)', async () => {
    const dash = await seedDashboard(db);
    const stored = { items: ['a', 'b'] };
    const w = await seedWidget(db, {
      type: 'google_calendar',
      config: JSON.stringify({ icsUrl: 'https://example.com/x.ics' }),
      lastDataJson: JSON.stringify(stored),
    });
    await assign(db, dash.id, w.id);

    const res = await buildRenderSnapshot(db, dash.id, sample(), CTX);
    expect(res.snapshot!.slots[0]!.data).toEqual(stored);
  });

  it('computed widget → computed now; fresh per build, not persisted, no events', async () => {
    const dash = await seedDashboard(db);
    const w = await seedWidget(db, {
      type: 'datetime',
      config: JSON.stringify({ formatPattern: 'YYYY-MM-DDTHH:mm:ss.SSS' }),
      lastDataJson: null,
    });
    await assign(db, dash.id, w.id);

    const first = await buildRenderSnapshot(db, dash.id, sample(), CTX);
    const firstData = first.snapshot!.slots[0]!.data as { iso: string };
    expect(typeof firstData.iso).toBe('string');

    // Not persisted (Req 2.2): the widget's lastDataJson stays null.
    const afterRow = await db.query.widgets.findFirst({ where: eq(schema.widgets.id, w.id) });
    expect(afterRow!.lastDataJson).toBeNull();

    // No widget-fetch events recorded (Req 2.2).
    const events = await db.query.events.findMany();
    expect(events.filter((e) => e.eventType.startsWith('widget-fetch'))).toHaveLength(0);

    // Fresh per build (Req 2.1): a later build yields a newer timestamp.
    await new Promise((r) => setTimeout(r, 5));
    const second = await buildRenderSnapshot(db, dash.id, sample(), CTX);
    const secondData = second.snapshot!.slots[0]!.data as { iso: string };
    expect(new Date(secondData.iso).getTime()).toBeGreaterThanOrEqual(
      new Date(firstData.iso).getTime(),
    );
  });

  it('a failing computed widget leaves its slot null and the rest renders (Req 2.4)', async () => {
    const dash = await seedDashboard(db);
    // countdown with an invalid target → its fetch throws; the slot should degrade to null.
    const bad = await seedWidget(db, {
      type: 'countdown',
      config: JSON.stringify({ targetDate: 'not-a-date' }),
    });
    const good = await seedWidget(db, {
      type: 'static_text',
      config: JSON.stringify({ text: 'ok' }),
    });
    await assign(db, dash.id, bad.id, 0);
    await assign(db, dash.id, good.id, 1);

    const res = await buildRenderSnapshot(db, dash.id, sample(), CTX);
    expect(res.snapshot).not.toBeNull();
    const badSlot = res.snapshot!.slots.find((s) => s.slotIndex === 0)!;
    const goodSlot = res.snapshot!.slots.find((s) => s.slotIndex === 1)!;
    expect(badSlot.data).toBeNull();
    expect(goodSlot.data).toEqual({ text: 'ok' });
  });

  it('reports a reason when the dashboard is missing', async () => {
    const res = await buildRenderSnapshot(db, 99999, sample(), CTX);
    expect(res.snapshot).toBeNull();
    expect(res).toMatchObject({ reason: 'dashboard-not-found' });
  });

  it('carries resolution, box style and language into the snapshot', async () => {
    const dash = await seedDashboard(db);
    const res = await buildRenderSnapshot(db, dash.id, { width: 400, height: 300 }, CTX, 7);
    const snap = res.snapshot!;
    expect(snap.width).toBe(400);
    expect(snap.height).toBe(300);
    expect(snap.deviceId).toBe(7);
    expect(snap.language).toBe('en');
    expect(snap.box.boxBorderStyle).toBe('none');
    expect(snap.layout.layoutTemplate).toBe('single');
  });
});

describe('snapshot token store', () => {
  const makeSnap = (): RenderSnapshot => ({
    dashboardId: 1,
    deviceId: null,
    width: 800,
    height: 480,
    slots: [],
    layout: { layoutTemplate: 'single' },
    box: {
      boxBorderStyle: 'none',
      boxBorderWidth: 1,
      boxBorderColor: '#000000',
      boxBackground: 'transparent',
    },
    language: 'en',
  });

  it('registers a token and reads it back exactly once (single-use)', () => {
    const snap = makeSnap();
    const token = registerSnapshot(snap);
    expect(token).toMatch(/[0-9a-f-]{36}/);

    expect(takeSnapshot(token)).toBe(snap);
    // Second read is gone.
    expect(takeSnapshot(token)).toBeNull();
  });

  it('returns null for an unknown token', () => {
    expect(takeSnapshot('does-not-exist')).toBeNull();
  });

  it('returns null once the 60 s TTL has elapsed', () => {
    const base = 1_000_000;
    const token = registerSnapshot(makeSnap(), base);
    // Just before expiry → still valid.
    expect(takeSnapshot(token, base + SNAPSHOT_TTL_MS - 1)).not.toBeNull();

    const token2 = registerSnapshot(makeSnap(), base);
    // At/after expiry → null.
    expect(takeSnapshot(token2, base + SNAPSHOT_TTL_MS)).toBeNull();
  });

  it('mints distinct tokens for distinct registrations', () => {
    const a = registerSnapshot(makeSnap());
    const b = registerSnapshot(makeSnap());
    expect(a).not.toBe(b);
  });
});
