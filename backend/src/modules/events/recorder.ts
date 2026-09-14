/**
 * Event recorder — the single write entry point for the Event Tracing feature
 * (the `Event_Recorder`). Producers call the fire-and-forget `recordEvent()`;
 * `insertEvent()` is exported separately so tests can await the store write
 * deterministically.
 *
 * Recording is non-blocking: a failure to record an event must never break the
 * operation that produced it (Req 1.*). On error the recorder logs at `warn`
 * via the module logger and drops the event.
 *
 * After the store write succeeds, the recorder also mirrors the event to a
 * dedicated, clearly-tagged Pino child logger `{ module: 'event-trace' }` at
 * info level (Req 14). The mirror is a convenience backstop only — the events
 * table remains the authoritative query surface. The mirror is gated (image
 * downloads are mirrored only for error statuses), redacted (it carries only
 * the already-redacted description + structured refs), and best-effort (a
 * logging failure is swallowed and never affects the producer).
 */
import type { Logger } from 'pino';

import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import type { EventType } from './eventTypes.js';

/** Maximum stored short-description length; longer descriptions are truncated (Req 1.6). */
export const MAX_DESCRIPTION_LENGTH = 500;

export interface RecordEventInput {
  type: EventType;
  description: string;
  deviceId?: number | null;
  dashboardId?: number | null;
  widgetId?: number | null;
}

/**
 * Base Pino logger used by the recorder. Set once at startup via
 * `setEventRecorderLogger`. Used only for the `warn` on a recording failure.
 */
let eventRecorderLogger: Logger | undefined;

/**
 * Tagged child logger `{ module: 'event-trace' }` used for the log mirror
 * (Req 14.5). Derived in `setEventRecorderLogger` from the base logger so the
 * mirror is distinct from generic diagnostic output.
 */
let eventTraceLogger: Logger | undefined;

/** Injectable clock; defaults to real time. Overridden by tests via `_setEventClock`. */
let now: () => Date = () => new Date();

/**
 * Stores a Pino logger for use by the recorder. Recording failures are logged
 * at `warn` on the base logger; the log mirror uses a tagged child logger
 * `{ module: 'event-trace' }` derived here (Req 14.5).
 */
export function setEventRecorderLogger(logger: Logger): void {
  eventRecorderLogger = logger;
  eventTraceLogger = logger.child({ module: 'event-trace' });
}

/** Sets the injectable clock for deterministic timestamp tests. */
export function _setEventClock(clock: () => Date): void {
  now = clock;
}

/**
 * Awaitable insert used internally and by tests. Truncates the description to
 * `MAX_DESCRIPTION_LENGTH` (Req 1.6), stamps `createdAt` as a UTC ISO-8601
 * value from the injectable clock (Req 1.4), and writes `null` for any omitted
 * entity reference (Req 1.3).
 */
export async function insertEvent(db: DbClient, input: RecordEventInput): Promise<void> {
  await db.insert(schema.events).values({
    eventType: input.type,
    createdAt: now().toISOString(),
    description: input.description.slice(0, MAX_DESCRIPTION_LENGTH),
    deviceId: input.deviceId ?? null,
    dashboardId: input.dashboardId ?? null,
    widgetId: input.widgetId ?? null,
  });
}

/**
 * HTTP statuses that trigger a log mirror for `image-download` events (Req
 * 14.2). Successful/not-modified polls (200/304) are recorded in the events
 * table but deliberately not mirrored to keep the log volume bounded (Req
 * 14.1) — one image download happens per poll per device.
 */
const IMAGE_DOWNLOAD_ERROR_STATUSES = new Set([401, 404, 503]);

/**
 * Decides whether an event should be mirrored to the tagged log (Req 14.1–14.3).
 *
 * Every event type is always mirrored except `image-download`, which is
 * mirrored only for error statuses (401/404/503) and skipped for 200/304.
 *
 * PARSING ASSUMPTION: the image producer formats the HTTP status into the
 * description with a parseable leading token, e.g. `HTTP <code> ...`. We read
 * the first integer found in the description as the status code. If no status
 * can be parsed we choose the safe default of NOT mirroring: only
 * 200/304/401/404/503 are expected for image downloads, and only error statuses
 * are meant to mirror, so an unparseable value is treated as a non-error.
 */
function shouldMirror(input: RecordEventInput): boolean {
  if (input.type !== 'image-download') {
    return true;
  }
  const match = /\d+/.exec(input.description);
  if (match === null) {
    return false;
  }
  return IMAGE_DOWNLOAD_ERROR_STATUSES.has(Number(match[0]));
}

/**
 * Mirrors a recorded event to the tagged child logger `{ module: 'event-trace' }`
 * at info level as a single structured line (Req 14). Applies the image-download
 * error-only gate (Req 14.1–14.3) and carries only the already-redacted
 * `description` and structured refs, so no device token or admin credential
 * value can appear (Req 14.4). Best-effort: any logging failure is swallowed and
 * never propagates to the producer. Exported for tests.
 */
export function mirrorToLog(input: RecordEventInput): void {
  try {
    if (!shouldMirror(input)) {
      return;
    }
    // Re-stamp createdAt from the module clock so it matches the value stamped
    // by insertEvent (which uses the same clock) for consistency (Req 1.4).
    const fields: Record<string, unknown> = {
      eventType: input.type,
      createdAt: now().toISOString(),
      description: input.description,
    };
    if (input.deviceId != null) {
      fields.deviceId = input.deviceId;
    }
    if (input.dashboardId != null) {
      fields.dashboardId = input.dashboardId;
    }
    if (input.widgetId != null) {
      fields.widgetId = input.widgetId;
    }
    eventTraceLogger?.info(fields, input.description);
  } catch {
    // Best-effort mirror: a logging failure must never affect the producer.
  }
}

/**
 * Fire-and-forget: schedules the store write on the next tick and never throws
 * to the caller (Req: non-blocking). On success it mirrors the event to the
 * tagged log (Req 14) inside the same continuation; on failure it logs at `warn`
 * and drops the event.
 */
export function recordEvent(db: DbClient, input: RecordEventInput): void {
  setImmediate(() => {
    void insertEvent(db, input)
      .then(() => mirrorToLog(input))
      .catch((err: unknown) => {
        eventRecorderLogger?.warn(`Failed to record trace event: ${String(err)}`);
      });
  });
}
