import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { desc } from 'drizzle-orm';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { MAX_DESCRIPTION_LENGTH, insertEvent } from './recorder.js';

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
describe('recorder description length bound (Property 4)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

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
