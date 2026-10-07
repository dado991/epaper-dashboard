/**
 * Route tests for the Layouts_API (flexible-layouts spec, Task 5).
 *
 * Uses a bare Fastify instance (no auth) with a freshly migrated temp DB — the
 * migrate runner seeds the seven read-only built-ins — and drives requests
 * through Fastify `inject`, in the isolated route-testing style used elsewhere
 * in the repo. Covers the error->HTTP mapping (404/409/400), the 201/204 bodies,
 * and `GET /api/layouts/:id/dashboards` ordering + empty list.
 *
 * Requirements: 3.1, 3.2, 3.3, 3.4, 4.3, 7.5, 8.1, 8.2, 8.4, 8.5
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { registerLayoutRoutes } from './routes.js';
import { LAYOUT_TEMPLATE_KEYS } from '../dashboards/layoutTemplates.js';

let app: FastifyInstance;
let db: DbClient;
let cleanup: () => void;

/** Returns the id of a seeded built-in by its builtin key. */
async function builtinId(key: string): Promise<number> {
  const row = await db.query.layouts.findFirst({ where: eq(schema.layouts.builtinKey, key) });
  return row!.id;
}

/** Creates a custom layout via the API and returns the parsed body. */
async function createCustom(
  body: Record<string, unknown> = {
    name: 'Custom',
    basePresetKey: '2x1',
    dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
  },
): Promise<{ id: number; [k: string]: unknown }> {
  const resp = await app.inject({ method: 'POST', url: '/api/layouts', payload: body });
  expect(resp.statusCode).toBe(201);
  return resp.json();
}

/** Inserts a dashboard referencing `layoutId`. The former `layoutTemplate`
 * column has been dropped (Task 7); dashboards bind their layout via
 * `layoutId` only. */
async function insertDashboard(layoutId: number, name = 'dash'): Promise<number> {
  const [row] = await db
    .insert(schema.dashboards)
    .values({ name, orientation: 'portrait', layoutId })
    .returning();
  return row!.id;
}

beforeEach(async () => {
  const testDb = createTestDb();
  db = testDb.db;
  cleanup = testDb.cleanup;

  app = Fastify();
  registerLayoutRoutes(app, db);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  cleanup();
});

// ─── GET /api/layouts ─────────────────────────────────────────────────────────

describe('GET /api/layouts', () => {
  it('returns the seeded built-ins first (by builtinKey) then customs by id', async () => {
    const first = await createCustom({
      name: 'A',
      basePresetKey: '2x1',
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });
    const second = await createCustom({
      name: 'B',
      basePresetKey: '2x2',
      dividerPercentages: { columnSizes: [50, 50], rowSizes: [50, 50] },
    });

    const resp = await app.inject({ method: 'GET', url: '/api/layouts' });
    expect(resp.statusCode).toBe(200);
    const list = resp.json() as Array<{
      id: number;
      builtinKey: string | null;
    }>;

    const builtins = list.filter((l) => l.builtinKey !== null);
    const customs = list.filter((l) => l.builtinKey === null);

    // Built-ins precede customs.
    expect(list.slice(0, builtins.length).every((l) => l.builtinKey !== null)).toBe(true);
    // One built-in per base preset, ascending by builtinKey.
    expect(builtins).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);
    const keys = builtins.map((l) => l.builtinKey!);
    expect(keys).toEqual([...keys].sort());
    // Customs in creation (ascending id) order.
    expect(customs.map((l) => l.id)).toEqual([first.id, second.id]);
  });
});

// ─── GET /api/layouts/:id ───────────────────────────────────────────────────────

describe('GET /api/layouts/:id', () => {
  it('returns the layout with parsed dividerPercentages', async () => {
    const created = await createCustom();
    const resp = await app.inject({ method: 'GET', url: `/api/layouts/${created.id}` });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toMatchObject({
      id: created.id,
      name: 'Custom',
      basePresetKey: '2x1',
      builtinKey: null,
      readOnly: 0,
      dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    });
  });

  it('maps a missing id to 404 (Req 4.3)', async () => {
    const resp = await app.inject({ method: 'GET', url: '/api/layouts/99999' });
    expect(resp.statusCode).toBe(404);
    expect(resp.json()).toHaveProperty('error');
  });

  it('maps a non-numeric id to 400', async () => {
    const resp = await app.inject({ method: 'GET', url: '/api/layouts/abc' });
    expect(resp.statusCode).toBe(400);
  });
});

// ─── GET /api/layouts/:id/dashboards ────────────────────────────────────────────

describe('GET /api/layouts/:id/dashboards (Req 7.5)', () => {
  it('returns referencing dashboards as {id,name}[] in ascending id order', async () => {
    const layout = await createCustom();
    const d1 = await insertDashboard(layout.id, 'first');
    const d2 = await insertDashboard(layout.id, 'second');

    const resp = await app.inject({
      method: 'GET',
      url: `/api/layouts/${layout.id}/dashboards`,
    });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toEqual([
      { id: d1, name: 'first' },
      { id: d2, name: 'second' },
    ]);
  });

  it('returns an empty list when no dashboard references the layout', async () => {
    const layout = await createCustom();
    const resp = await app.inject({
      method: 'GET',
      url: `/api/layouts/${layout.id}/dashboards`,
    });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toEqual([]);
  });

  it('maps a missing layout id to 404', async () => {
    const resp = await app.inject({ method: 'GET', url: '/api/layouts/99999/dashboards' });
    expect(resp.statusCode).toBe(404);
  });
});

// ─── POST /api/layouts (201 + 400 mapping) ──────────────────────────────────────

describe('POST /api/layouts', () => {
  it('creates a custom layout and returns 201 with the created body (Req 3.1)', async () => {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/layouts',
      payload: {
        name: 'My Layout',
        basePresetKey: '2x1',
        dividerPercentages: { columnSizes: [70, 30], rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(201);
    expect(resp.json()).toMatchObject({
      name: 'My Layout',
      basePresetKey: '2x1',
      builtinKey: null,
      readOnly: 0,
      dividerPercentages: { columnSizes: [70, 30], rowSizes: [100] },
    });
    expect((resp.json() as { id: number }).id).toBeGreaterThan(0);
  });

  it('rejects a non-string name at the route layer with 400', async () => {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/layouts',
      payload: {
        name: 123,
        basePresetKey: '2x1',
        dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('rejects a non-array sizes payload at the route layer with 400', async () => {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/layouts',
      payload: {
        name: 'x',
        basePresetKey: '2x1',
        dividerPercentages: { columnSizes: 'nope', rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('maps an invalid base preset to 400 (Req 3.2)', async () => {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/layouts',
      payload: {
        name: 'x',
        basePresetKey: 'not-a-preset',
        dividerPercentages: { columnSizes: [100], rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('maps a blank name to 400 (Req 3.3)', async () => {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/layouts',
      payload: {
        name: '   ',
        basePresetKey: '2x1',
        dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('maps dividers that do not sum to 100 to 400 (Req 3.4)', async () => {
    const resp = await app.inject({
      method: 'POST',
      url: '/api/layouts',
      payload: {
        name: 'x',
        basePresetKey: '2x1',
        dividerPercentages: { columnSizes: [60, 50], rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(400);
  });
});

// ─── PATCH /api/layouts/:id (mapping) ───────────────────────────────────────────

describe('PATCH /api/layouts/:id', () => {
  it('persists valid name/divider updates and returns the updated layout', async () => {
    const created = await createCustom();
    const resp = await app.inject({
      method: 'PATCH',
      url: `/api/layouts/${created.id}`,
      payload: {
        name: 'Renamed',
        dividerPercentages: { columnSizes: [80, 20], rowSizes: [100] },
      },
    });
    expect(resp.statusCode).toBe(200);
    expect(resp.json()).toMatchObject({
      id: created.id,
      name: 'Renamed',
      dividerPercentages: { columnSizes: [80, 20], rowSizes: [100] },
    });
  });

  it('maps a missing id to 404 (Req 4.3)', async () => {
    const resp = await app.inject({
      method: 'PATCH',
      url: '/api/layouts/99999',
      payload: { name: 'x' },
    });
    expect(resp.statusCode).toBe(404);
  });

  it('maps a read-only built-in to 409 (Req 8.2)', async () => {
    const id = await builtinId('2x1');
    const resp = await app.inject({
      method: 'PATCH',
      url: `/api/layouts/${id}`,
      payload: { name: 'renamed' },
    });
    expect(resp.statusCode).toBe(409);
  });

  it('maps a base-preset change to 400', async () => {
    const created = await createCustom();
    const resp = await app.inject({
      method: 'PATCH',
      url: `/api/layouts/${created.id}`,
      payload: { basePresetKey: '2x2' },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('maps an invalid name to 400', async () => {
    const created = await createCustom();
    const resp = await app.inject({
      method: 'PATCH',
      url: `/api/layouts/${created.id}`,
      payload: { name: '   ' },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('maps sub-minimum dividers to 400', async () => {
    const created = await createCustom();
    const resp = await app.inject({
      method: 'PATCH',
      url: `/api/layouts/${created.id}`,
      payload: { dividerPercentages: { columnSizes: [5, 95], rowSizes: [100] } },
    });
    expect(resp.statusCode).toBe(400);
  });

  it('rejects a non-array sizes payload at the route layer with 400', async () => {
    const created = await createCustom();
    const resp = await app.inject({
      method: 'PATCH',
      url: `/api/layouts/${created.id}`,
      payload: { dividerPercentages: { columnSizes: [60, 40] } },
    });
    expect(resp.statusCode).toBe(400);
  });
});

// ─── DELETE /api/layouts/:id (204 + 404/409 mapping) ───────────────────────────

describe('DELETE /api/layouts/:id', () => {
  it('deletes an unused custom layout and returns 204 with an empty body (Req 8.3)', async () => {
    const created = await createCustom();
    const resp = await app.inject({ method: 'DELETE', url: `/api/layouts/${created.id}` });
    expect(resp.statusCode).toBe(204);
    expect(resp.body).toBe('');

    // The layout is gone.
    const after = await app.inject({ method: 'GET', url: `/api/layouts/${created.id}` });
    expect(after.statusCode).toBe(404);
  });

  it('maps a missing id to 404 (Req 8.5)', async () => {
    const resp = await app.inject({ method: 'DELETE', url: '/api/layouts/99999' });
    expect(resp.statusCode).toBe(404);
  });

  it('maps a read-only built-in to 409 (Req 8.2)', async () => {
    const id = await builtinId('single');
    const resp = await app.inject({ method: 'DELETE', url: `/api/layouts/${id}` });
    expect(resp.statusCode).toBe(409);
  });

  it('maps an in-use layout to 409 carrying the references list (Req 8.1, 8.4)', async () => {
    const layout = await createCustom();
    const d1 = await insertDashboard(layout.id, 'alpha');
    const d2 = await insertDashboard(layout.id, 'beta');

    const resp = await app.inject({ method: 'DELETE', url: `/api/layouts/${layout.id}` });
    expect(resp.statusCode).toBe(409);
    const body = resp.json() as { error: string; references: { id: number; name: string }[] };
    expect(body).toHaveProperty('error');
    expect(body.references).toEqual([
      { id: d1, name: 'alpha' },
      { id: d2, name: 'beta' },
    ]);

    // The layout is left intact.
    const after = await app.inject({ method: 'GET', url: `/api/layouts/${layout.id}` });
    expect(after.statusCode).toBe(200);
  });
});
