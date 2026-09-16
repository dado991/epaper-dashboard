import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { desc, eq } from 'drizzle-orm';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { EVENT_TYPES } from './eventTypes.js';
import {
  MAX_DESCRIPTION_LENGTH,
  _setEventClock,
  insertEvent,
  type RecordEventInput,
} from './recorder.js';

/**
 * DB-backed property tests for the recorder's awaitable `insertEvent`
 * (Feature: event-tracing). These cover the persistence contract of a single
 * recorded Trace_Event:
 *
 *   - Property 1: round-trip of type/timestamp/description + unique ids
 *   - Property 2: independent entity-reference persistence (null when omitted)
 *   - Property 3: createdAt stamped as a UTC ISO-8601 value
 *   - Property 4: description truncation to MAX_DESCRIPTION_LENGTH
 *
 * Each test migrates one fresh temp SQLite DB via `testHelpers` and awaits
 * `insertEvent` directly for deterministic, non-fire-and-forget writes. Tests
 * that pin the clock via `_setEventClock` restore the real clock in the shared
 * `afterEach` so a fixed timestamp never leaks between tests. The log-mirror
 * side of the recorder (`mirrorToLog`) is covered separately in
 * `recorder.mirror.test.ts`.
 */

const NUM_RUNS = 100;

/** An arbitrary valid recorder input drawing its type from the fixed taxonomy. */
const recordEventInputArb: fc.Arbitrary<RecordEventInput> = fc.record({
  type: fc.constantFrom(...EVENT_TYPES),
  description: fc.string(),
  deviceId: fc.option(fc.integer({ min: 1 }), { nil: undefined }),
  dashboardId: fc.option(fc.integer({ min: 1 }), { nil: undefined }),
  widgetId: fc.option(fc.integer({ min: 1 }), { nil: undefined }),
});

describe('recorder insertEvent persistence', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    // Restore the default clock so a fixed timestamp never leaks between tests.
    _setEventClock(() => new Date());
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  // **Feature: event-tracing, Property 1: For any recorded Trace_Event, reading
  // it back yields the same event type, creation timestamp, and short
  // description, and its identifier is unique across all recorded events.**
  //
  // **Validates: Requirements 1.1**
  it('round-trips event type, timestamp, and description; ids are unique', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        fc.array(recordEventInputArb, { minLength: 1, maxLength: 6 }),
        fc.date({
          min: new Date('1970-01-01T00:00:00.000Z'),
          max: new Date('9999-12-31T23:59:59.999Z'),
          noInvalidDate: true,
        }),
        async (inputs, when) => {
          // Deterministic timestamp for this iteration's inserts.
          const expectedCreatedAt = when.toISOString();
          _setEventClock(() => when);

          const insertedIds: number[] = [];

          for (const input of inputs) {
            // Snapshot rows before the insert to identify the newly added row.
            const before = await client.query.events.findMany({
              columns: { id: true },
            });
            const beforeIds = new Set(before.map((r) => r.id));

            await insertEvent(client, input);

            const after = await client.query.events.findMany();
            const inserted = after.find((r) => !beforeIds.has(r.id));
            expect(inserted).toBeDefined();

            // Read back explicitly by id to confirm the persisted row.
            const found = await client.query.events.findFirst({
              where: eq(schema.events.id, inserted!.id),
            });
            expect(found).toBeDefined();

            // The description is truncated to MAX_DESCRIPTION_LENGTH and is a
            // prefix of the input, so compare against the truncated expectation.
            const expectedDescription = input.description.slice(0, MAX_DESCRIPTION_LENGTH);

            expect(found!.eventType).toBe(input.type);
            expect(found!.description).toBe(expectedDescription);
            expect(found!.createdAt).toBe(expectedCreatedAt);

            insertedIds.push(inserted!.id);
          }

          // Identifiers are unique across all recorded events.
          const allRows = await client.query.events.findMany({ columns: { id: true } });
          const allIds = allRows.map((r) => r.id);
          expect(new Set(allIds).size).toBe(allIds.length);

          // And the ids we just inserted in this run are all distinct.
          expect(new Set(insertedIds).size).toBe(insertedIds.length);

          // Clean the table so iterations stay isolated on the shared DB.
          await client.delete(schema.events);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  // Feature: event-tracing, Property 2: For any Trace_Event recorded with an
  // arbitrary subset of device/dashboard/widget references, each reference is
  // persisted independently and returned unchanged, with null stored for every
  // reference not provided.
  //
  // Validates: Requirements 1.2, 1.3
  it('persists each provided entity reference unchanged and stores null for omitted ones', async () => {
    const client = db();

    // Each ref is independently present (an arbitrary integer) or absent
    // (undefined). Absent refs must be stored as null (Req 1.3); present refs
    // must round-trip unchanged (Req 1.2).
    const optionalRef = fc.option(fc.integer(), { nil: undefined });

    await fc.assert(
      fc.asyncProperty(
        optionalRef,
        optionalRef,
        optionalRef,
        async (deviceId, dashboardId, widgetId) => {
          const input: RecordEventInput = {
            type: 'dashboard-created',
            description: 'ref persistence check',
            deviceId,
            dashboardId,
            widgetId,
          };

          await insertEvent(client, input);

          // Read back the most recently inserted row.
          const rows = await client.select().from(schema.events).orderBy(schema.events.id);
          const stored = rows[rows.length - 1];
          expect(stored).toBeDefined();

          // Each provided ref equals the given value; each omitted ref is null.
          expect(stored!.deviceId).toBe(deviceId ?? null);
          expect(stored!.dashboardId).toBe(dashboardId ?? null);
          expect(stored!.widgetId).toBe(widgetId ?? null);

          // References are independent: present values are not affected by the
          // presence/absence of the others.
          if (deviceId !== undefined) expect(stored!.deviceId).toBe(deviceId);
          else expect(stored!.deviceId).toBeNull();
          if (dashboardId !== undefined) expect(stored!.dashboardId).toBe(dashboardId);
          else expect(stored!.dashboardId).toBeNull();
          if (widgetId !== undefined) expect(stored!.widgetId).toBe(widgetId);
          else expect(stored!.widgetId).toBeNull();
        },
      ),
      { numRuns: 200 },
    );
  });

  it('stores null for all three references when none are provided', async () => {
    const client = db();

    await insertEvent(client, {
      type: 'settings-updated',
      description: 'no refs',
    });

    const stored = await client.query.events.findFirst({
      where: eq(schema.events.description, 'no refs'),
    });
    expect(stored).toBeDefined();
    expect(stored!.deviceId).toBeNull();
    expect(stored!.dashboardId).toBeNull();
    expect(stored!.widgetId).toBeNull();
  });

  // Feature: event-tracing, Property 3: For any recording time, the stored
  // createdAt is that time expressed as a UTC value.
  //
  // The recorder stamps createdAt via the injectable clock's `now().toISOString()`
  // (Req 1.4). `Date.prototype.toISOString()` always renders in UTC and ends with
  // 'Z', so for any recording time the persisted value must equal
  // `date.toISOString()` and carry the trailing 'Z'.
  //
  // Validates: Requirements 1.4
  it('stores createdAt as the recording time expressed in UTC (ISO-8601, ends with Z)', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        // Constrain to a sane, representable date range (excluding Invalid Date).
        fc.date({
          min: new Date('1970-01-01T00:00:00.000Z'),
          max: new Date('2999-12-31T23:59:59.999Z'),
          noInvalidDate: true,
        }),
        async (theDate) => {
          _setEventClock(() => theDate);

          await insertEvent(client, {
            type: 'dashboard-created',
            description: 'timestamp property test',
            dashboardId: 1,
          });

          // Read back the most-recently inserted event.
          const [stored] = await client
            .select()
            .from(schema.events)
            .orderBy(desc(schema.events.id))
            .limit(1);

          expect(stored).toBeDefined();
          expect(stored!.createdAt).toBe(theDate.toISOString());
          expect(stored!.createdAt.endsWith('Z')).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  // Feature: event-tracing, Property 4: For any input description, the stored
  // short description is no longer than 500 characters and is a prefix of the
  // input.
  //
  // The recorder truncates via `description.slice(0, MAX_DESCRIPTION_LENGTH)`
  // (Req 1.6). For any input description the persisted value must therefore have
  // length <= MAX_DESCRIPTION_LENGTH and equal `input.slice(0,
  // MAX_DESCRIPTION_LENGTH)` (i.e. be a prefix of the input).
  //
  // Validates: Requirements 1.6
  it('stores a description no longer than 500 chars that is a prefix of the input', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(
        // Include descriptions well over the 500-char bound so truncation is
        // exercised, alongside shorter ones that must be stored unchanged.
        fc.string({ maxLength: 2000 }),
        async (description) => {
          await insertEvent(client, {
            type: 'dashboard-created',
            description,
            dashboardId: 1,
          });

          // Read back the most-recently inserted event.
          const [stored] = await client
            .select()
            .from(schema.events)
            .orderBy(desc(schema.events.id))
            .limit(1);

          expect(stored).toBeDefined();
          expect(stored!.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_LENGTH);
          expect(stored!.description).toBe(description.slice(0, MAX_DESCRIPTION_LENGTH));
        },
      ),
      { numRuns: 100 },
    );
  });
});
