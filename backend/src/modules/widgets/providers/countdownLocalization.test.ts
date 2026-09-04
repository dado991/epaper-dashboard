/**
 * Property test for countdown past-event message localization.
 *
 * Feature: widget-dashboard-localization
 * - Property 8: Countdown past-event message matches the configured language
 *   (Req 6.1, 6.2)
 *
 * The past-event message is baked into `CountdownData.pastMessage` at fetch
 * time from `strings(language).countdownEventPassed`. For any past-event data
 * and any language, the rendered fragment must contain that language's
 * translation of the past-event message.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { countdownProvider, type CountdownData, type CountdownConfig } from './countdown.js';
import { strings, type Language } from './i18n.js';

/** Languages the system supports. */
const LANGUAGES: Language[] = ['en', 'it'];

/**
 * Builds a past-event CountdownData for a given language, with the
 * language-dependent `pastMessage` resolved exactly as the fetch path does.
 */
function pastEventData(language: Language, label: string): CountdownData {
  return {
    label,
    targetDate: '2020-01-01T00:00:00.000Z',
    remainingMs: -1000,
    days: 0,
    hours: 0,
    minutes: 0,
    seconds: 0,
    isPast: true,
    pastMessage: strings(language).countdownEventPassed,
  };
}

/** HTML-escapes text the same way the provider's `escapeHtml` does. */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Minimal config; typography options are optional for CountdownConfig. */
const CONFIG: CountdownConfig = { targetDate: '2020-01-01T00:00:00.000Z' };

describe('Feature: widget-dashboard-localization, Property 8: Countdown past-event message matches the configured language', () => {
  /**
   * **Validates: Requirements 6.1, 6.2**
   *
   * For any past-event CountdownData and any language, the rendered fragment
   * contains that language's past-event translation.
   */
  it('renders the configured language past-event message', () => {
    fc.assert(
      fc.property(fc.constantFrom(...LANGUAGES), fc.string(), (language, label) => {
        const data = pastEventData(language, label);
        const fragment = countdownProvider.render(data, CONFIG);

        const expected = escapeHtml(strings(language).countdownEventPassed);
        expect(fragment).toContain(expected);
      }),
      { numRuns: 200 },
    );
  });
});
