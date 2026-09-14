import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { TraceEvent } from '../api';
import { formatDatetime, formatEventLine } from './useEventLog';

/**
 * Arbitrary that produces a random TraceEvent. The fields relevant to
 * formatEventLine (eventType, createdAt, description) are randomized broadly:
 * - eventType: EVENT-like uppercase tokens plus arbitrary non-empty strings.
 * - createdAt: a valid ISO string derived from a random Date.
 * - description: arbitrary strings that may contain '-', '[', ']' etc.
 */
const eventTypeArb = fc.oneof(
  fc.constantFrom(
    'DEVICE_ENROLLED',
    'DASHBOARD_RENDERED',
    'WIDGET_REFRESHED',
    'RENDER_FAILED',
    'IMAGE_SERVED',
  ),
  // Arbitrary tokens are allowed to contain '-', '[' etc. but not ']', since a
  // ']' inside the type would make the "first ]" the wrong segment boundary
  // (real event types are ']'-free uppercase tokens).
  fc.string({ minLength: 1 }).filter((s) => !s.includes(']')),
);

const traceEventArb: fc.Arbitrary<TraceEvent> = fc.record({
  id: fc.integer({ min: 1 }),
  eventType: eventTypeArb,
  // fc.date() can yield invalid dates; constrain to a valid range and exclude
  // invalid dates so toISOString() always succeeds.
  createdAt: fc
    .date({
      min: new Date('1970-01-01T00:00:00.000Z'),
      max: new Date('2200-01-01T00:00:00.000Z'),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString()),
  description: fc.string(),
  deviceId: fc.option(fc.integer({ min: 1 }), { nil: null }),
  dashboardId: fc.option(fc.integer({ min: 1 }), { nil: null }),
  widgetId: fc.option(fc.integer({ min: 1 }), { nil: null }),
});

describe('formatEventLine display format', () => {
  // **Feature: event-tracing, Property 14: For any Trace_Event, the rendered line places the Event_Type in the [ITEM TYPE] segment, the timestamp in the <datetime> segment, and the description in the short-description segment, in the format `<datetime> [ITEM TYPE] short description`.**
  // Validates: Requirements 11.1, 11.2, 11.3
  it('places eventType, datetime and description in the correct segments (Property 14)', () => {
    // Pin locale so formatDatetime output is deterministic across environments.
    const locale = 'en-US';

    fc.assert(
      fc.property(traceEventArb, (e) => {
        const line = formatEventLine(e, locale);
        // Recompute via the updated formatter so the datetime (24-hour clock)
        // stays in sync with the implementation.
        const datetime = formatDatetime(e.createdAt, locale);

        // Exact format: `<datetime> [ITEM TYPE] short description`.
        expect(line).toBe(`${datetime} [${e.eventType}] ${e.description}`);

        // The <datetime> segment leads the line, followed by the [ITEM TYPE].
        expect(line.startsWith(`${datetime} [${e.eventType}] `)).toBe(true);

        // The description occupies the final segment even if it contains dashes.
        const prefix = `${datetime} [${e.eventType}] `;
        expect(line.slice(prefix.length)).toBe(e.description);

        // The [ITEM TYPE] segment (between the first '[' and first ']') equals eventType.
        const firstOpen = line.indexOf('[');
        const firstClose = line.indexOf(']');
        expect(line.slice(firstOpen + 1, firstClose)).toBe(e.eventType);
      }),
      { numRuns: 200 },
    );
  });
});
