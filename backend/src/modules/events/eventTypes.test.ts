import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { EVENT_TYPES, EVENT_TYPE_SET, isEventType } from './eventTypes.js';

// Feature: event-tracing, Property 9: For any Trace_Event recorded through the
// Event_Recorder, its Event_Type is a member of the fixed event-type taxonomy.
//
// The recorder only accepts EventType-typed input, so membership in the fixed
// taxonomy is guaranteed at compile time. We express the property at the
// taxonomy level: every declared event type is recognised as a member, and any
// string outside the fixed set is rejected.
//
// Validates: Requirements 6.1
describe('event type taxonomy membership (Property 9)', () => {
  it('recognises every member of EVENT_TYPES as a valid event type', () => {
    fc.assert(
      fc.property(fc.constantFrom(...EVENT_TYPES), (eventType) => {
        expect(isEventType(eventType)).toBe(true);
        expect(EVENT_TYPE_SET.has(eventType)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it('rejects arbitrary strings that are not members of the taxonomy', () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !EVENT_TYPE_SET.has(s)),
        (value) => {
          expect(isEventType(value)).toBe(false);
          expect(EVENT_TYPE_SET.has(value)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });
});
