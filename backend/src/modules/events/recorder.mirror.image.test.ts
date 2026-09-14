import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Logger } from 'pino';

import { mirrorToLog, setEventRecorderLogger, type RecordEventInput } from './recorder.js';

// Feature: event-tracing, Property 18: For any recorded image-download
// Trace_Event, the Event_Recorder emits a mirrored log line if and only if the
// captured HTTP status is an error status of 401, 404, or 503; image-download
// events with status 200 or 304 are recorded in the Event_Store but produce no
// mirrored log line.
//
// This test focuses on the mirror gate: it drives arbitrary HTTP statuses drawn
// from the expected image-download set {200, 304, 401, 404, 503}, formats them
// into the description as `HTTP <code> ...` (the image producer's format, with
// the status as the first integer), calls the synchronous `mirrorToLog`, and
// asserts a mirrored info line is emitted on the tagged `{ module: 'event-trace' }`
// child logger if and only if the status is an error status (401/404/503). The
// Event_Store write for these events is covered by the image-download capture
// test (6.2) and the recorder persistence tests.
//
// Validates: Requirements 14.2, 14.3

const ERROR_STATUSES = new Set([401, 404, 503]);

/**
 * Builds a fake Pino logger whose `.child()` returns a child logger that
 * captures every `.info()` call into `infoCalls`. Only the surface used by the
 * recorder (`child`, `info`) is implemented; the rest is cast through `unknown`.
 */
function createFakeLogger(): { logger: Logger; infoCalls: unknown[][] } {
  const infoCalls: unknown[][] = [];
  const child = {
    info: (...args: unknown[]): void => {
      infoCalls.push(args);
    },
  } as unknown as Logger;
  const logger = {
    child: (): Logger => child,
  } as unknown as Logger;
  return { logger, infoCalls };
}

describe('recorder image-download error-only mirroring (Property 18)', () => {
  afterEach(() => {
    // Nothing global to restore: each run installs its own fake logger.
  });

  it('mirrors an image-download line iff the HTTP status is 401/404/503', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(200, 304, 401, 404, 503),
        // Optional entity refs to exercise the structured-refs path.
        fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: undefined }),
        (status, deviceId, dashboardId) => {
          const { logger, infoCalls } = createFakeLogger();
          setEventRecorderLogger(logger);

          const input: RecordEventInput = {
            type: 'image-download',
            description: `HTTP ${status} image download for device`,
            deviceId,
            dashboardId,
          };

          mirrorToLog(input);

          const emitted = infoCalls.length;
          if (ERROR_STATUSES.has(status)) {
            // Error status: exactly one mirrored line.
            expect(emitted).toBe(1);
          } else {
            // 200/304: recorded in the store but no mirrored line.
            expect(emitted).toBe(0);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
