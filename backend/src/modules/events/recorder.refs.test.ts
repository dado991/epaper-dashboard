import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { insertEvent, type RecordEventInput } from './recorder.js';

/**
 * Feature: event-tracing, Property 2: For any Trace_Event recorded with an
 * arbitrary subset of device/dashboard/widget references, each reference is
 * persisted independently and returned unchanged, with null stored for every
 * reference not provided.
 *
 * Validates: Requirements 1.2, 1.3
 */
describe('recorder — entity reference persistence (Property 2)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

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
          const rows = await client
            .select()
            .from(schema.events)
            .orderBy(schema.events.id);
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
});
