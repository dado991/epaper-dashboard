import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { desc } from 'drizzle-orm';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { _setEventClock, insertEvent } from './recorder.js';

// Feature: event-tracing, Property 3: For any recording time, the stored
// createdAt is that time expressed as a UTC value.
//
// The recorder stamps createdAt via the injectable clock's `now().toISOString()`
// (Req 1.4). `Date.prototype.toISOString()` always renders in UTC and ends with
// 'Z', so for any recording time the persisted value must equal
// `date.toISOString()` and carry the trailing 'Z'.
//
// Validates: Requirements 1.4
describe('recorder UTC timestamp (Property 3)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    // Restore the default clock so other recorder tests are unaffected.
    _setEventClock(() => new Date());
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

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
});
