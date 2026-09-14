import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { EVENT_TYPES, type EventType } from './eventTypes.js';
import { listEvents, MAX_EVENT_LIMIT, type EventFilter } from './service.js';

/**
 * Feature: event-tracing, Property 13: For any set of stored events and any
 * combination of filter criteria (time range, device, dashboard, widget, event
 * type), a filtered query returns exactly the events satisfying every selected
 * criterion and no others.
 *
 * Validates: Requirements 9.3, 9.4, 9.5, 9.6, 10.2, 10.3, 10.4
 *
 * Filters combine with AND semantics; time bounds are inclusive gte/lte on
 * createdAt and entity ids + eventType use equality. We assert soundness (no
 * extra events) and completeness (no missing events) by comparing the returned
 * id-set against a reference predicate evaluated in JS.
 *
 * Timestamp comparison caveat: createdAt is stored/compared as an ISO string.
 * We only ever use fixed-length UTC ISO strings (`toISOString()` output ending
 * in `Z`, all with millisecond precision), so lexicographic string comparison
 * of createdAt matches chronological comparison — the same ordering SQLite's
 * gte/lte apply and the same ordering our JS reference predicate applies.
 */
describe('listEvents — filter soundness and completeness (Property 13)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  // A stored event with known, controllable attributes. createdAt is one of a
  // fixed pool of fixed-length ISO strings so string ordering == time ordering.
  interface GenEvent {
    eventType: EventType;
    createdAt: string;
    deviceId: number | null;
    dashboardId: number | null;
    widgetId: number | null;
  }

  // Fixed pool of same-length UTC ISO timestamps (all end in `Z`, ms precision).
  // Lexicographic order equals chronological order for these.
  const TIMESTAMPS = [
    '2025-01-01T00:00:00.000Z',
    '2025-01-02T00:00:00.000Z',
    '2025-01-03T12:30:00.000Z',
    '2025-02-01T00:00:00.000Z',
    '2025-03-15T08:45:00.000Z',
    '2025-06-30T23:59:59.000Z',
    '2025-12-31T00:00:00.000Z',
  ];

  // Small id spaces so filters actually hit multiple events (and sometimes
  // miss). null models an unassociated reference.
  const idOrNull = fc.oneof(
    fc.constant<number | null>(null),
    fc.integer({ min: 1, max: 3 }),
  );

  const eventArb: fc.Arbitrary<GenEvent> = fc.record({
    eventType: fc.constantFrom(...EVENT_TYPES),
    createdAt: fc.constantFrom(...TIMESTAMPS),
    deviceId: idOrNull,
    dashboardId: idOrNull,
    widgetId: idOrNull,
  });

  // An arbitrary filter: each criterion is independently present or absent.
  // Time bounds are drawn from the same timestamp pool so ranges are meaningful.
  const filterArb: fc.Arbitrary<EventFilter> = fc.record(
    {
      from: fc.constantFrom(...TIMESTAMPS),
      to: fc.constantFrom(...TIMESTAMPS),
      deviceId: fc.integer({ min: 1, max: 3 }),
      dashboardId: fc.integer({ min: 1, max: 3 }),
      widgetId: fc.integer({ min: 1, max: 3 }),
      eventType: fc.constantFrom(...EVENT_TYPES),
    },
    { requiredKeys: [] },
  );

  // Reference predicate: an event matches the filter iff it satisfies every
  // present criterion (AND). Absent criteria are ignored.
  function matches(e: GenEvent, f: EventFilter): boolean {
    if (f.from !== undefined && !(e.createdAt >= f.from)) return false;
    if (f.to !== undefined && !(e.createdAt <= f.to)) return false;
    if (f.deviceId !== undefined && e.deviceId !== f.deviceId) return false;
    if (f.dashboardId !== undefined && e.dashboardId !== f.dashboardId) return false;
    if (f.widgetId !== undefined && e.widgetId !== f.widgetId) return false;
    if (f.eventType !== undefined && e.eventType !== f.eventType) return false;
    return true;
  }

  it('returns exactly the events satisfying every selected criterion', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        fc.array(eventArb, { minLength: 1, maxLength: 20 }),
        filterArb,
        async (genEvents, filter) => {
          // Fresh table per run so ids/events are isolated.
          await client.delete(schema.events);

          // Insert events with explicit createdAt so ordering/comparison is
          // fully controlled, and capture the assigned id per event.
          const inserted: { id: number; event: GenEvent }[] = [];
          for (const e of genEvents) {
            const [row] = await client
              .insert(schema.events)
              .values({
                eventType: e.eventType,
                createdAt: e.createdAt,
                description: 'filter test',
                deviceId: e.deviceId,
                dashboardId: e.dashboardId,
                widgetId: e.widgetId,
              })
              .returning({ id: schema.events.id });
            inserted.push({ id: row!.id, event: e });
          }

          // Expected id-set from the reference predicate.
          const expectedIds = new Set(
            inserted.filter(({ event }) => matches(event, filter)).map(({ id }) => id),
          );

          // Query with a large limit so the limit never hides matching events.
          const rows = await listEvents(client, { ...filter, limit: MAX_EVENT_LIMIT });
          const actualIds = new Set(rows.map((r) => r.id));

          // Soundness: every returned event actually matches (no extras).
          // Completeness: every matching event is returned (none missing).
          expect(actualIds).toEqual(expectedIds);
        },
      ),
      { numRuns: 100 },
    );
  });
});
