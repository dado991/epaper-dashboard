/**
 * Route tests for the Event Tracing admin API (task 8.3, Req 9.1, 9.3, 9.5, 9.6).
 *
 * Uses a bare Fastify instance (no auth) with a freshly migrated temp DB, in the
 * spirit of the isolated route-testing style used elsewhere in the repo, and
 * drives requests through Fastify `inject`. Events are seeded directly into the
 * `events` table with known createdAt/eventType/refs so ordering and filtering
 * can be asserted deterministically.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { MAX_EVENT_LIMIT } from './service.js';
import { EVENT_TYPES } from './eventTypes.js';
import { registerEventRoutes } from './routes.js';

interface SeedEvent {
  eventType: string;
  createdAt: string;
  description: string;
  deviceId?: number;
  dashboardId?: number;
  widgetId?: number;
}

describe('event query routes', () => {
  let app: FastifyInstance;
  let db: DbClient;
  let cleanup: () => void;

  async function seed(events: SeedEvent[]): Promise<void> {
    await db.insert(schema.events).values(
      events.map((e) => ({
        eventType: e.eventType,
        createdAt: e.createdAt,
        description: e.description,
        deviceId: e.deviceId ?? null,
        dashboardId: e.dashboardId ?? null,
        widgetId: e.widgetId ?? null,
      })),
    );
  }

  beforeEach(async () => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;

    app = Fastify();
    registerEventRoutes(app, db);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    cleanup();
  });

  describe('GET /api/events - validation (400s)', () => {
    it('rejects an out-of-taxonomy eventType with 400 (Req 9.5)', async () => {
      const resp = await app.inject({
        method: 'GET',
        url: '/api/events?eventType=not-a-real-type',
      });
      expect(resp.statusCode).toBe(400);
    });

    it('rejects a malformed deviceId with 400 (Req 9.4)', async () => {
      for (const bad of ['abc', '-1', '0', '1.5']) {
        const resp = await app.inject({
          method: 'GET',
          url: `/api/events?deviceId=${bad}`,
        });
        expect(resp.statusCode, `deviceId=${bad}`).toBe(400);
      }
    });

    it('rejects a malformed dashboardId / widgetId with 400', async () => {
      const dashResp = await app.inject({
        method: 'GET',
        url: '/api/events?dashboardId=abc',
      });
      expect(dashResp.statusCode).toBe(400);

      const widgetResp = await app.inject({
        method: 'GET',
        url: '/api/events?widgetId=-1',
      });
      expect(widgetResp.statusCode).toBe(400);
    });

    it('rejects a malformed from/to datetime with 400 (Req 9.6)', async () => {
      const fromResp = await app.inject({
        method: 'GET',
        url: '/api/events?from=notadate',
      });
      expect(fromResp.statusCode).toBe(400);

      const toResp = await app.inject({
        method: 'GET',
        url: '/api/events?to=notadate',
      });
      expect(toResp.statusCode).toBe(400);
    });

    it('rejects a malformed limit with 400', async () => {
      for (const bad of ['0', 'abc', '-5']) {
        const resp = await app.inject({
          method: 'GET',
          url: `/api/events?limit=${bad}`,
        });
        expect(resp.statusCode, `limit=${bad}`).toBe(400);
      }
    });
  });

  describe('GET /api/events - ordering and filtering', () => {
    it('returns events in createdAt DESC order (Req 9.1)', async () => {
      await seed([
        { eventType: 'device-created', createdAt: '2025-01-01T10:00:00.000Z', description: 'a' },
        { eventType: 'device-updated', createdAt: '2025-01-03T10:00:00.000Z', description: 'c' },
        { eventType: 'device-deleted', createdAt: '2025-01-02T10:00:00.000Z', description: 'b' },
      ]);

      const resp = await app.inject({ method: 'GET', url: '/api/events' });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as Array<{ createdAt: string; description: string }>;
      expect(body.map((e) => e.description)).toEqual(['c', 'b', 'a']);

      // Timestamps are strictly descending.
      const times = body.map((e) => Date.parse(e.createdAt));
      for (let i = 1; i < times.length; i++) {
        expect(times[i - 1]!).toBeGreaterThanOrEqual(times[i]!);
      }
    });

    it('filters by eventType, returning only matching rows (Req 9.5)', async () => {
      await seed([
        { eventType: 'image-download', createdAt: '2025-01-01T10:00:00.000Z', description: 'dl1' },
        { eventType: 'device-created', createdAt: '2025-01-02T10:00:00.000Z', description: 'dev' },
        { eventType: 'image-download', createdAt: '2025-01-03T10:00:00.000Z', description: 'dl2' },
      ]);

      const resp = await app.inject({
        method: 'GET',
        url: '/api/events?eventType=image-download',
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as Array<{ eventType: string; description: string }>;
      expect(body).toHaveLength(2);
      expect(body.every((e) => e.eventType === 'image-download')).toBe(true);
      // Still most-recent-first within the filtered set.
      expect(body.map((e) => e.description)).toEqual(['dl2', 'dl1']);
    });

    it('filters by deviceId, returning only matching rows (Req 9.4)', async () => {
      await seed([
        {
          eventType: 'image-download',
          createdAt: '2025-01-01T10:00:00.000Z',
          description: 'dev1',
          deviceId: 1,
        },
        {
          eventType: 'image-download',
          createdAt: '2025-01-02T10:00:00.000Z',
          description: 'dev2',
          deviceId: 2,
        },
      ]);

      const resp = await app.inject({ method: 'GET', url: '/api/events?deviceId=1' });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as Array<{ deviceId: number; description: string }>;
      expect(body).toHaveLength(1);
      expect(body[0]!.deviceId).toBe(1);
      expect(body[0]!.description).toBe('dev1');
    });

    it('filters by a time range, returning only in-range rows (Req 9.6, 9.3)', async () => {
      await seed([
        {
          eventType: 'device-created',
          createdAt: '2025-01-01T10:00:00.000Z',
          description: 'before',
        },
        {
          eventType: 'device-created',
          createdAt: '2025-01-05T10:00:00.000Z',
          description: 'inside',
        },
        {
          eventType: 'device-created',
          createdAt: '2025-01-10T10:00:00.000Z',
          description: 'after',
        },
      ]);

      const resp = await app.inject({
        method: 'GET',
        url: '/api/events?from=2025-01-03T00:00:00.000Z&to=2025-01-07T00:00:00.000Z',
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as Array<{ description: string }>;
      expect(body.map((e) => e.description)).toEqual(['inside']);
    });

    it('combines filters with AND semantics (Req 9.3)', async () => {
      await seed([
        {
          eventType: 'image-download',
          createdAt: '2025-01-01T10:00:00.000Z',
          description: 'match',
          deviceId: 1,
        },
        {
          eventType: 'image-download',
          createdAt: '2025-01-02T10:00:00.000Z',
          description: 'wrong-device',
          deviceId: 2,
        },
        {
          eventType: 'device-created',
          createdAt: '2025-01-03T10:00:00.000Z',
          description: 'wrong-type',
          deviceId: 1,
        },
      ]);

      const resp = await app.inject({
        method: 'GET',
        url: '/api/events?eventType=image-download&deviceId=1',
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as Array<{ description: string }>;
      expect(body.map((e) => e.description)).toEqual(['match']);
    });
  });

  describe('GET /api/events - limit handling', () => {
    it('accepts a very large limit (clamped in the service) and returns 200 with at most the seeded count', async () => {
      await seed([
        { eventType: 'device-created', createdAt: '2025-01-01T10:00:00.000Z', description: 'a' },
        { eventType: 'device-created', createdAt: '2025-01-02T10:00:00.000Z', description: 'b' },
      ]);

      const resp = await app.inject({
        method: 'GET',
        url: `/api/events?limit=${MAX_EVENT_LIMIT * 10}`,
      });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as unknown[];
      expect(body.length).toBeLessThanOrEqual(2);
      expect(body).toHaveLength(2);
    });
  });

  describe('GET /api/event-types', () => {
    it('returns the fixed taxonomy under { types: [...] }', async () => {
      const resp = await app.inject({ method: 'GET', url: '/api/event-types' });
      expect(resp.statusCode).toBe(200);
      const body = resp.json() as { types: string[] };
      expect(Array.isArray(body.types)).toBe(true);
      expect(body.types).toEqual([...EVENT_TYPES]);
      expect(body.types).toContain('image-download');
    });
  });
});
