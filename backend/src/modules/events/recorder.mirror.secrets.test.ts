import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Logger } from 'pino';

import { EVENT_TYPES } from './eventTypes.js';
import { mirrorToLog, setEventRecorderLogger } from './recorder.js';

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

describe('recorder log-mirror secret exclusion (Property 19)', () => {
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
