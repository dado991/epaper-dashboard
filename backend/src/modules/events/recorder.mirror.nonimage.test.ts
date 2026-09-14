import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Logger } from 'pino';

import { EVENT_TYPES } from './eventTypes.js';
import { mirrorToLog, setEventRecorderLogger } from './recorder.js';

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

describe('recorder log mirror for non-image-download events (Property 17)', () => {
  afterEach(() => {
    // Leave the recorder without a logger so a stray mirror is a no-op and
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
          const traceChild = children.find(
            (c) => c.bindings.module === 'event-trace',
          );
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
