import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { createDevice, regenerateDeviceToken } from '../devices/service.js';

/**
 * Feature: event-tracing, Property 8: For any device token generated during
 * device creation or refresh, no recorded event description contains the token
 * value.
 *
 * Validates: Requirements 5.2
 *
 * `createDevice` records a fire-and-forget `device-created` event and
 * `regenerateDeviceToken` records a fire-and-forget `device-token-refreshed`
 * event. Both return the one-time plaintext token. This property asserts that
 * the token value never leaks into any recorded event description, while also
 * asserting the expected events actually exist so the property is not
 * vacuously true.
 */

/**
 * Flushes the fire-and-forget `recordEvent` continuation. `recordEvent`
 * schedules the store write on `setImmediate`; the extra `setTimeout` gives the
 * async insert time to settle before we query.
 */
async function flushRecordEvent(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('devices — token value exclusion from event descriptions (Property 8)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function db() {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  // Each iteration performs two device operations (create + refresh), each with
  // a fire-and-forget event write we must poll for, plus fixed flush delays.
  // The behaviour under test — a high-entropy random token never appearing in
  // any event description — is identical across iterations and does not need
  // 100 runs to establish. A modest run count keeps the property meaningful and
  // well within a sane timeout; the explicit timeout below stops it from being
  // at the mercy of vitest's 5s default as the per-iteration cost adds up.
  it('never records the plaintext token in any event description on create or refresh', async () => {
    const client = db();

    await fc.assert(
      fc.asyncProperty(fc.string({ minLength: 1, maxLength: 60 }), async (name) => {
        // --- Create ---
        const created = await createDevice(client, {
          name,
          resolutionWidth: 800,
          resolutionHeight: 480,
          orientation: 'landscape',
          colorModel: '1bit-mono',
          conversionAlgorithm: 'threshold',
        });
        const createToken = created.deviceToken;
        expect(createToken.length).toBeGreaterThan(0);

        await flushRecordEvent();

        const afterCreate = await client
          .select()
          .from(schema.events)
          .where(eq(schema.events.deviceId, created.id));

        // The device-created event must exist (non-vacuous).
        expect(afterCreate.some((e) => e.eventType === 'device-created')).toBe(true);
        // No description contains the plaintext token (Req 5.2).
        for (const event of afterCreate) {
          expect(event.description.includes(createToken)).toBe(false);
        }

        // --- Refresh ---
        const refreshed = await regenerateDeviceToken(client, created.id);
        expect(refreshed).not.toBeNull();
        const refreshToken = refreshed!.deviceToken;
        expect(refreshToken.length).toBeGreaterThan(0);
        // A refresh must issue a distinct token from the creation token.
        expect(refreshToken).not.toBe(createToken);

        await flushRecordEvent();

        const afterRefresh = await client
          .select()
          .from(schema.events)
          .where(eq(schema.events.deviceId, created.id));

        // The device-token-refreshed event must exist (non-vacuous).
        expect(afterRefresh.some((e) => e.eventType === 'device-token-refreshed')).toBe(true);
        // No description contains either the new token or the original token.
        for (const event of afterRefresh) {
          expect(event.description.includes(refreshToken)).toBe(false);
          expect(event.description.includes(createToken)).toBe(false);
        }
      }),
      { numRuns: 25 },
    );
  }, 30_000);
});
