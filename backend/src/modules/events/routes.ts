/**
 * Admin API routes for the Event Tracing feature (Req 9.1-9.6). Registered on
 * the admin listener (8080) inside the authenticated block in `app.ts`.
 *
 * - `GET /api/events`: query trace events with optional filters (time range,
 *   entity ids, event type) and a clamped limit; returns `EventRecord[]`
 *   ordered most-recent-first.
 * - `GET /api/event-types`: expose the fixed taxonomy for the GUI filter
 *   dropdown.
 *
 * Validation mirrors the existing route style (manual `typeof`/`Number` checks,
 * `reply.code(400)` on bad input). Query params arrive as strings, so numeric
 * ones are coerced with `Number()` before being passed to the filter.
 */
import type { FastifyInstance } from 'fastify';

import type { DbClient } from '../../db/client.js';
import { listEvents, type EventFilter } from './service.js';
import { EVENT_TYPES, isEventType } from './eventTypes.js';

interface EventsQuery {
  from?: string;
  to?: string;
  deviceId?: string;
  dashboardId?: string;
  widgetId?: string;
  eventType?: string;
  limit?: string;
}

/**
 * Registers the event query routes on the admin listener. All routes are
 * protected by the auth hook (they don't appear in PUBLIC_ADMIN_ROUTES).
 * Requirements 9.1-9.6.
 */
export function registerEventRoutes(app: FastifyInstance, db: DbClient): void {
  // List trace events matching the provided filters, most-recent-first.
  app.get<{ Querystring: EventsQuery }>('/api/events', async (request, reply) => {
    const { from, to, deviceId, dashboardId, widgetId, eventType, limit } = request.query ?? {};

    const filter: EventFilter = {};

    // Time range (Req 9.6): must parse as valid dates; pass through as ISO strings.
    if (from !== undefined) {
      if (typeof from !== 'string' || from.length === 0 || Number.isNaN(Date.parse(from))) {
        return reply.code(400).send({ error: 'from must be a valid datetime' });
      }
      filter.from = from;
    }
    if (to !== undefined) {
      if (typeof to !== 'string' || to.length === 0 || Number.isNaN(Date.parse(to))) {
        return reply.code(400).send({ error: 'to must be a valid datetime' });
      }
      filter.to = to;
    }

    // Entity ids (Req 9.4): positive integers.
    if (deviceId !== undefined) {
      const id = Number(deviceId);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'deviceId must be a positive integer' });
      }
      filter.deviceId = id;
    }
    if (dashboardId !== undefined) {
      const id = Number(dashboardId);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
      }
      filter.dashboardId = id;
    }
    if (widgetId !== undefined) {
      const id = Number(widgetId);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'widgetId must be a positive integer' });
      }
      filter.widgetId = id;
    }

    // Event type (Req 9.5): must be a member of the fixed taxonomy.
    if (eventType !== undefined) {
      if (typeof eventType !== 'string' || !isEventType(eventType)) {
        return reply.code(400).send({ error: 'eventType is not a valid event type' });
      }
      filter.eventType = eventType;
    }

    // Limit (Req 9.2): positive integer; the service clamps it to its bounds.
    if (limit !== undefined) {
      const parsed = Number(limit);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        return reply.code(400).send({ error: 'limit must be a positive integer' });
      }
      filter.limit = parsed;
    }

    return listEvents(db, filter);
  });

  // Expose the fixed event-type taxonomy for the GUI filter dropdown (Req 6.1).
  app.get('/api/event-types', async () => {
    return { types: EVENT_TYPES };
  });
}
