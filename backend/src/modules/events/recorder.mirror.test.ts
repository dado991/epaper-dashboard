import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Logger } from 'pino';

import { EVENT_TYPES } from './eventTypes.js';
import { mirrorToLog, setEventRecorderLogger, type RecordEventInput } from './recorder.js';

/**
 * Property tests for the recorder's synchronous log-mirror path
 * (`mirrorToLog` + `setEventRecorderLogger`), Feature: event-tracing. These
 * cover the mirror gate and mirror content, independent of the DB (the
 * Event_Store persistence is covered in `recorder.test.ts`):
 *
 *   - Property 17: every non-image-download event emits exactly one info line
 *     on the tagged `{ module: 'event-trace' }` child.
 *   - Property 18: image-download events mirror iff the HTTP status is an error
 *     status (401/404/503).
 *   - Property 19: no mirrored line ever contains a secret sentinel that was
 *     not part of the provided input fields.
 *
 * Each nested describe installs its own fake logger via `setEventRecorderLogger`
 * (the fakes differ by what they capture), so no shared global state leaks
 * between them.
 */

// ---------------------------------------------------------------------------
// Property 17: non-image-download events always mirror exactly one line
// ---------------------------------------------------------------------------

// Feature: event-tracing, Property 17: For any recorded Trace_Event whose
// Event_Type is not image-download, the Event_Recorder emits exactly one
// corresponding info-level line on the tagged `{ module: 'event-trace' }` child
// logger.
//
// `setEventRecorderLogger` derives the tagged child via
// `logger.child({ module: 'event-trace' })`, and `mirrorToLog` emits a single
// info-level line through that child. The image-download error-only gate does
// not apply to non-image-download events, so every such event must produce
// exactly one info line on the tagged child (Req 14.1, 14.5).
//
// Validates: Requirements 14.1, 14.5
describe('recorder log mirror for non-image-download events (Property 17)', () => {
  interface ChildLoggerSpy {
    bindings: Record<string, unknown>;
    infoCalls: unknown[][];
  }

  /**
   * Fake Pino-like logger whose `.child(bindings)` returns a spy child recording
   * its bindings and capturing every `.info(...)` call. Only the surface the
   * recorder touches is implemented; it is cast to `Logger` for injection.
   */
  function createFakeLogger(): { logger: Logger; children: ChildLoggerSpy[] } {
    const children: ChildLoggerSpy[] = [];
    const logger = {
      child(bindings: Record<string, unknown>) {
        const spy: ChildLoggerSpy = { bindings, infoCalls: [] };
        children.push(spy);
        return {
          info(...args: unknown[]) {
            spy.infoCalls.push(args);
          },
        };
      },
    } as unknown as Logger;
    return { logger, children };
  }

  const nonImageEventTypes = EVENT_TYPES.filter((t) => t !== 'image-download');

  afterEach(() => {
    // Leave the recorder without a real logger so a stray mirror is a no-op and
    // does not leak into other tests.
    setEventRecorderLogger(createFakeLogger().logger);
  });

  it('emits exactly one info line on the { module: "event-trace" } child for each non-image event', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...nonImageEventTypes),
        fc.string({ maxLength: 600 }),
        fc.option(fc.integer(), { nil: undefined }),
        fc.option(fc.integer(), { nil: undefined }),
        fc.option(fc.integer(), { nil: undefined }),
        (type, description, deviceId, dashboardId, widgetId) => {
          const { logger, children } = createFakeLogger();
          setEventRecorderLogger(logger);

          // The tagged child logger derived in setEventRecorderLogger.
          const traceChild = children.find((c) => c.bindings.module === 'event-trace');
          expect(traceChild).toBeDefined();

          mirrorToLog({ type, description, deviceId, dashboardId, widgetId });

          // Exactly one info-level line on the tagged child per event.
          expect(traceChild!.infoCalls).toHaveLength(1);
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Property 18: image-download events mirror iff the status is an error status
// ---------------------------------------------------------------------------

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
describe('recorder image-download error-only mirroring (Property 18)', () => {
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

// ---------------------------------------------------------------------------
// Property 19: no mirrored line ever contains an unprovided secret sentinel
// ---------------------------------------------------------------------------

// Feature: event-tracing, Property 19: For any recorded Trace_Event, no
// mirrored log line contains any device token value or admin credential value.
//
// The Log_Mirror carries only the fields it is handed — eventType, createdAt,
// description, and the numeric entity references — and never injects or derives
// any other data (Req 14.4). Producers keep secrets (device token values, admin
// credentials) out of the already-redacted description, so a secret sentinel
// that is not present in any provided input field can never appear in the
// mirrored output.
//
// The strongest testable form: for any input whose provided fields do NOT
// contain a given secret sentinel, neither the structured object nor the
// message string emitted on the tagged child logger contains that sentinel.
//
// Validates: Requirements 14.4
describe('recorder log-mirror secret exclusion (Property 19)', () => {
  /** A captured mirrored line: the structured object and the message string. */
  interface CapturedLine {
    obj: unknown;
    msg: unknown;
  }

  /**
   * A fake Pino logger that captures info(obj, msg) calls on the tagged child
   * logger produced by `.child({ module: 'event-trace' })`. Only the child's
   * emissions are captured, matching how the recorder mirrors events.
   */
  function createCapturingLogger(): { logger: Logger; captured: CapturedLine[] } {
    const captured: CapturedLine[] = [];
    const child = {
      info: (obj: unknown, msg?: unknown): void => {
        captured.push({ obj, msg });
      },
    } as unknown as Logger;
    const logger = {
      child: () => child,
      warn: (): void => {},
      info: (): void => {},
    } as unknown as Logger;
    return { logger, captured };
  }

  /** Serialize a captured line into a single searchable string. */
  function lineToText(line: CapturedLine): string {
    return `${JSON.stringify(line.obj)} ${String(line.msg)}`;
  }

  afterEach(() => {
    // Restore a benign logger so other recorder tests are unaffected.
    const { logger } = createCapturingLogger();
    setEventRecorderLogger(logger);
  });

  it('never emits a secret sentinel that was not part of the provided input fields', () => {
    fc.assert(
      fc.property(
        // A token-like / credential-like secret sentinel. Made distinctive so a
        // random arbitrary description is astronomically unlikely to contain it.
        fc
          .string({ minLength: 8, maxLength: 40 })
          .map((s) => `SECRET-${s.replace(/\s/g, '')}-TOKEN`),
        // Use an error status so image-download events are also mirrored,
        // exercising every event type through the mirror path.
        fc.constantFrom(...EVENT_TYPES),
        fc.string({ maxLength: 600 }),
        fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 1_000_000 }), { nil: undefined }),
        (sentinel, type, rawDescription, deviceId, dashboardId, widgetId) => {
          // Contract precondition: producers keep secrets out of descriptions.
          // Strip any accidental occurrence of the sentinel and, for
          // image-download, ensure an error status so the line is mirrored.
          const safeDescription = rawDescription.split(sentinel).join('');
          const description =
            type === 'image-download' ? `HTTP 503 ${safeDescription}` : safeDescription;

          const { logger, captured } = createCapturingLogger();
          setEventRecorderLogger(logger);

          mirrorToLog({ type, description, deviceId, dashboardId, widgetId });

          // No mirrored line (object or message) may contain the sentinel that
          // was never part of any provided input field.
          for (const line of captured) {
            expect(lineToText(line)).not.toContain(sentinel);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
