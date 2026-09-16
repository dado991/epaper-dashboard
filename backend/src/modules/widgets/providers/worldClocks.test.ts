/**
 * Unit and property tests for the World Clocks provider (`world_clocks`).
 *
 * The provider is compute-only: `fetch()` derives each clock's local time,
 * analog hand angles, and (for non-home clocks) an offset + day-relative label
 * against a Home_Clock, using `dayjs()` for "now". Because the computation
 * reads the wall clock, the fetch tests pin time with `vi.setSystemTime(...)`
 * so angles/offsets/day-relatives are deterministic.
 *
 * Covers Requirements 3.4–3.12, plus the design's Property 2 (one failing item
 * does not fail the widget), Property 3 (render is pure and stable), Property 5
 * (empty-collection guard), and Property 8 (home-clock offset reference).
 */

import { describe, expect, it, vi, afterEach } from 'vitest';
import fc from 'fast-check';
import {
  worldClocksProvider,
  isValidTimeZone,
  formatOffsetLabel,
  computeDayRelative,
  type WorldClocksConfig,
  type WorldClocksData,
  type ClockEntryData,
  type ClockDisplayStyle,
  type DayRelative,
} from './worldClocks.js';
import { strings } from './i18n.js';
import type { ProviderContext } from './types.js';

// ─── Shared helpers ─────────────────────────────────────────────────────────

const NUM_RUNS = 100;

function ctxOf(overrides: Partial<ProviderContext> = {}): ProviderContext {
  return {
    timezone: 'UTC',
    unitSystem: 'metric',
    language: 'en',
    locale: 'en',
    ...overrides,
  };
}

/** HTML-escapes the same way the provider's internal `escapeHtml` does. */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

afterEach(() => {
  vi.useRealTimers();
});

// ─── Helper units: isValidTimeZone / formatOffsetLabel / computeDayRelative ───

describe('worldClocks helpers', () => {
  describe('isValidTimeZone', () => {
    it('accepts known IANA zones', () => {
      expect(isValidTimeZone('UTC')).toBe(true);
      expect(isValidTimeZone('Europe/Rome')).toBe(true);
      expect(isValidTimeZone('America/Los_Angeles')).toBe(true);
      expect(isValidTimeZone('Asia/Tokyo')).toBe(true);
    });

    it('rejects unknown/empty zones', () => {
      expect(isValidTimeZone('Not/AZone')).toBe(false);
      expect(isValidTimeZone('Mars/Olympus')).toBe(false);
      expect(isValidTimeZone('')).toBe(false);
    });
  });

  describe('formatOffsetLabel', () => {
    it('formats positive, negative, and zero offsets as ±H:MM', () => {
      expect(formatOffsetLabel(0)).toBe('+0:00');
      expect(formatOffsetLabel(210)).toBe('+3:30');
      expect(formatOffsetLabel(-750)).toBe('-12:30');
      expect(formatOffsetLabel(60)).toBe('+1:00');
      expect(formatOffsetLabel(-90)).toBe('-1:30');
    });
  });

  describe('computeDayRelative', () => {
    it('classifies equal/behind/ahead dates', () => {
      expect(computeDayRelative('2025-06-15', '2025-06-15')).toBe('today');
      expect(computeDayRelative('2025-06-14', '2025-06-15')).toBe('yesterday');
      expect(computeDayRelative('2025-06-16', '2025-06-15')).toBe('tomorrow');
    });
  });
});

// ─── fetch: hand angles for known times (Req 3.7) ────────────────────────────

describe('worldClocksProvider.fetch — hand angles', () => {
  it('computes 3:00 → hourAngle 90°, minuteAngle 0° for a UTC clock', async () => {
    // At this instant UTC local time is exactly 15:00 → 3 o'clock face.
    vi.setSystemTime(new Date('2025-06-15T15:00:00Z'));
    const config: WorldClocksConfig = { clocks: [{ label: 'UTC', timezone: 'UTC', isHome: true }] };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const clock = data.clocks[0]!;

    expect(clock.valid).toBe(true);
    expect(clock.hourAngle).toBe(90);
    expect(clock.minuteAngle).toBe(0);
  });

  it('computes 6:30 → hourAngle 195°, minuteAngle 180° for a UTC clock', async () => {
    // At this instant UTC local time is 06:30.
    vi.setSystemTime(new Date('2025-06-15T06:30:00Z'));
    const config: WorldClocksConfig = { clocks: [{ label: 'UTC', timezone: 'UTC', isHome: true }] };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const clock = data.clocks[0]!;

    expect(clock.hourAngle).toBe(195);
    expect(clock.minuteAngle).toBe(180);
  });

  it('advances the minute hand smoothly with seconds when showSeconds is set', async () => {
    // 06:30:30 UTC → minuteAngle = 30*6 + 30*0.1 = 183; secondAngle = 30*6 = 180.
    vi.setSystemTime(new Date('2025-06-15T06:30:30Z'));
    const config: WorldClocksConfig = {
      clocks: [{ label: 'UTC', timezone: 'UTC', isHome: true }],
      showSeconds: true,
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const clock = data.clocks[0]!;

    expect(clock.minuteAngle).toBeCloseTo(183, 5);
    expect(clock.secondAngle).toBe(180);
  });
});

// ─── fetch: offset + day-relative vs the Home_Clock (Req 3.6, 3.9) ────────────

describe('worldClocksProvider.fetch — offset & day-relative', () => {
  it('computes offset and day-relative for non-home clocks against the Home_Clock', async () => {
    // Home = UTC at 2025-06-15 12:00. Tokyo is +9 (same UTC day: 21:00, today).
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
      ],
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const tokyo = data.clocks[1]!;

    expect(tokyo.offsetLabel).toBe('+9:00');
    expect(tokyo.dayRelative).toBe('today');
  });

  it('reports a clock that rolls to tomorrow relative to home', async () => {
    // Home = UTC at 23:30 → 2025-06-15. Tokyo (+9) → 2025-06-16 08:30 → tomorrow.
    vi.setSystemTime(new Date('2025-06-15T23:30:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
      ],
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const tokyo = data.clocks[1]!;

    expect(tokyo.offsetLabel).toBe('+9:00');
    expect(tokyo.dayRelative).toBe('tomorrow');
  });

  it('reports a clock that rolls to yesterday relative to home', async () => {
    // Home = UTC at 00:30 → 2025-06-15. LA (-7 in summer) → 2025-06-14 17:30 → yesterday.
    vi.setSystemTime(new Date('2025-06-15T00:30:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'LA', timezone: 'America/Los_Angeles' },
      ],
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const la = data.clocks[1]!;

    expect(la.offsetLabel).toBe('-7:00');
    expect(la.dayRelative).toBe('yesterday');
  });

  it('leaves the Home_Clock without offset/day-relative and flags it isHome (Req 3.9)', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
      ],
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const home = data.clocks[0]!;

    expect(home.isHome).toBe(true);
    expect(home.offsetLabel).toBeUndefined();
    expect(home.dayRelative).toBeUndefined();
    expect(data.homeLabel).toBe('Home');
  });

  it('falls back to the first clock as Home_Clock when none is flagged (Req 3.4)', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'First', timezone: 'UTC' },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
      ],
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());

    expect(data.clocks[0]!.isHome).toBe(true);
    expect(data.clocks[0]!.offsetLabel).toBeUndefined();
    expect(data.clocks[1]!.isHome).toBe(false);
    expect(data.clocks[1]!.offsetLabel).toBeDefined();
    expect(data.homeLabel).toBe('First');
  });
});

// ─── fetch: display toggles (Req 3.10) ────────────────────────────────────────

describe('worldClocksProvider.fetch — display toggles', () => {
  it('showSeconds off omits secondAngle; on includes it', async () => {
    vi.setSystemTime(new Date('2025-06-15T06:30:30Z'));
    const base: WorldClocksConfig = { clocks: [{ label: 'UTC', timezone: 'UTC', isHome: true }] };

    const off = await worldClocksProvider.fetch(base, ctxOf());
    expect(off.clocks[0]!.secondAngle).toBeUndefined();
    expect(off.showSeconds).toBe(false);

    const on = await worldClocksProvider.fetch({ ...base, showSeconds: true }, ctxOf());
    expect(on.clocks[0]!.secondAngle).toBeDefined();
    expect(on.showSeconds).toBe(true);
  });

  it('showDate off omits date; on includes it', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const base: WorldClocksConfig = { clocks: [{ label: 'UTC', timezone: 'UTC', isHome: true }] };

    const off = await worldClocksProvider.fetch(base, ctxOf());
    expect(off.clocks[0]!.date).toBeUndefined();
    expect(off.showDate).toBe(false);

    const on = await worldClocksProvider.fetch({ ...base, showDate: true }, ctxOf());
    expect(on.clocks[0]!.date).toBeDefined();
    expect(on.showDate).toBe(true);
  });

  it('showOffset flows through to data and drives the rendered offset line', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
      ],
    };

    const withOffset = await worldClocksProvider.fetch({ ...config, showOffset: true }, ctxOf());
    const withoutOffset = await worldClocksProvider.fetch({ ...config, showOffset: false }, ctxOf());

    expect(withOffset.showOffset).toBe(true);
    expect(withoutOffset.showOffset).toBe(false);

    // The offset label ("+9:00") appears only when showOffset renders the line.
    expect(worldClocksProvider.render(withOffset, config)).toContain('+9:00');
    expect(worldClocksProvider.render(withoutOffset, config)).not.toContain('+9:00');
  });

  it('defaults displayStyle to analog', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const data = await worldClocksProvider.fetch(
      { clocks: [{ label: 'UTC', timezone: 'UTC', isHome: true }] },
      ctxOf(),
    );
    expect(data.displayStyle).toBe('analog');
  });
});

// ─── fetch: invalid zone & empty guard (Req 3.11, 3.12) ───────────────────────

describe('worldClocksProvider.fetch — validity & guards', () => {
  it('marks an invalid zone as valid:false instead of throwing (Req 3.11)', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const config: WorldClocksConfig = {
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'Bad', timezone: 'Not/AZone' },
      ],
    };

    const data = await worldClocksProvider.fetch(config, ctxOf());
    const bad = data.clocks[1]!;

    expect(bad.valid).toBe(false);
    expect(bad.time).toBe('');
    expect(bad.hourAngle).toBe(0);
    expect(bad.minuteAngle).toBe(0);
  });

  it('throws when clocks is empty (Req 3.12)', async () => {
    await expect(worldClocksProvider.fetch({ clocks: [] }, ctxOf())).rejects.toThrow();
  });

  it('throws when clocks is missing (Req 3.12)', async () => {
    await expect(
      worldClocksProvider.fetch({} as WorldClocksConfig, ctxOf()),
    ).rejects.toThrow();
  });
});

// ─── render: both styles produce output & escape HTML (Req 3.7, 3.8, 3.11) ────

describe('worldClocksProvider.render — styles & escaping', () => {
  async function fetchFor(style: ClockDisplayStyle): Promise<{
    data: WorldClocksData;
    config: WorldClocksConfig;
  }> {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const config: WorldClocksConfig = {
      displayStyle: style,
      showDate: true,
      clocks: [
        { label: 'Home', timezone: 'UTC', isHome: true },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
        { label: 'Bad', timezone: 'Not/AZone' },
      ],
    };
    const data = await worldClocksProvider.fetch(config, ctxOf());
    return { data, config };
  }

  it('analog style produces an inline SVG face and shows the invalid marker', async () => {
    const { data, config } = await fetchFor('analog');
    const html = worldClocksProvider.render(data, config);

    expect(html).toContain('<svg');
    expect(html).toContain('rotate(');
    expect(html).toContain('Home');
    expect(html).toContain(strings('en').worldClocksInvalidZone);
  });

  it('digital style produces the time text and shows the invalid marker', async () => {
    const { data, config } = await fetchFor('digital');
    const html = worldClocksProvider.render(data, config);

    expect(html).not.toContain('<svg');
    expect(html).toContain('Home');
    expect(html).toContain('Tokyo');
    expect(html).toContain(strings('en').worldClocksInvalidZone);
  });

  it('escapes HTML in clock labels in both styles', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));
    const evil = '<script>"x"&y';
    const config: WorldClocksConfig = {
      clocks: [{ label: evil, timezone: 'UTC', isHome: true }],
    };

    for (const style of ['analog', 'digital'] as ClockDisplayStyle[]) {
      const data = await worldClocksProvider.fetch({ ...config, displayStyle: style }, ctxOf());
      const html = worldClocksProvider.render(data, { ...config, displayStyle: style });
      expect(html).toContain(escapeHtml(evil));
      expect(html).not.toContain('<script>');
    }
  });

  it('render is pure: two calls on the same data yield identical output', async () => {
    const { data, config } = await fetchFor('analog');
    expect(worldClocksProvider.render(data, config)).toBe(worldClocksProvider.render(data, config));
  });

  it('render does no time math: output does not change when the wall clock moves', async () => {
    const { data, config } = await fetchFor('analog');
    const first = worldClocksProvider.render(data, config);
    // Advance real time significantly; a pure render must ignore it.
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    const second = worldClocksProvider.render(data, config);
    expect(second).toBe(first);
  });
});

// ─── Arbitraries for property tests ──────────────────────────────────────────

const VALID_ZONES = [
  'UTC',
  'Europe/Rome',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Tokyo',
  'Asia/Kolkata',
  'Australia/Sydney',
];
const INVALID_ZONES = ['Not/AZone', 'Mars/Olympus', 'Foo/Bar', ''];

const displayStyleArb: fc.Arbitrary<ClockDisplayStyle> = fc.constantFrom('analog', 'digital');
const dayRelativeArb: fc.Arbitrary<DayRelative> = fc.constantFrom('yesterday', 'today', 'tomorrow');

/** An arbitrary already-baked ClockEntryData (valid or invalid). */
const clockEntryDataArb: fc.Arbitrary<ClockEntryData> = fc.oneof(
  // Invalid clock.
  fc.record({
    label: fc.string({ maxLength: 20 }),
    valid: fc.constant(false),
    isHome: fc.boolean(),
    time: fc.constant(''),
    hourAngle: fc.constant(0),
    minuteAngle: fc.constant(0),
  }),
  // Valid clock with baked angles/time and optional fields.
  fc
    .record({
      label: fc.string({ maxLength: 20 }),
      isHome: fc.boolean(),
      time: fc.string({ maxLength: 12 }),
      hourAngle: fc.double({ min: 0, max: 360, noNaN: true }),
      minuteAngle: fc.double({ min: 0, max: 360, noNaN: true }),
      secondAngle: fc.option(fc.double({ min: 0, max: 360, noNaN: true }), { nil: undefined }),
      date: fc.option(fc.string({ maxLength: 20 }), { nil: undefined }),
      offsetLabel: fc.option(
        fc.integer({ min: -840, max: 840 }).map(formatOffsetLabel),
        { nil: undefined },
      ),
      dayRelative: fc.option(dayRelativeArb, { nil: undefined }),
    })
    .map((r) => ({ ...r, valid: true }) as ClockEntryData),
);

/** An arbitrary WorldClocksData with baked labels. */
const worldClocksDataArb: fc.Arbitrary<WorldClocksData> = fc
  .record({
    clocks: fc.array(clockEntryDataArb, { maxLength: 6 }),
    displayStyle: displayStyleArb,
    showOffset: fc.boolean(),
    showDate: fc.boolean(),
    showSeconds: fc.boolean(),
    homeLabel: fc.string({ maxLength: 20 }),
  })
  .map((r) => ({
    ...r,
    generatedAt: '2025-06-15T12:00:00.000Z',
    labels: {
      yesterday: strings('en').worldClocksYesterday,
      today: strings('en').worldClocksToday,
      tomorrow: strings('en').worldClocksTomorrow,
    },
  }));

// ─── Property 2: One failing item does not fail the widget ────────────────────

describe('Feature: new-widgets, Property 2: One failing item does not fail the widget', () => {
  /**
   * **Validates: Requirements 3.11, 3.12**
   *
   * A mix of valid and invalid zones must resolve to data whose invalid entries
   * are marked `valid:false` — the fetch never throws for a per-clock failure.
   */
  it('a mix of valid/invalid zones yields invalid entries rather than throwing', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));

    const clockArb = fc.oneof(
      fc.constantFrom(...VALID_ZONES).map((tz) => ({ tz, expectValid: true })),
      fc.constantFrom(...INVALID_ZONES).map((tz) => ({ tz, expectValid: false })),
    );

    await fc.assert(
      fc.asyncProperty(
        // Ensure at least one clock and at least one invalid zone in the mix.
        fc.array(clockArb, { minLength: 1, maxLength: 6 }),
        fc.constantFrom(...INVALID_ZONES),
        async (mix, forcedInvalid) => {
          const entries = [...mix, { tz: forcedInvalid, expectValid: false }];
          const config: WorldClocksConfig = {
            clocks: entries.map((e, i) => ({ label: `c${i}`, timezone: e.tz, isHome: i === 0 })),
          };

          const data = await worldClocksProvider.fetch(config, ctxOf());

          expect(data.clocks.length).toBe(entries.length);
          data.clocks.forEach((clock, i) => {
            expect(clock.valid).toBe(entries[i]!.expectValid);
          });
          // At least one invalid entry present, and the widget still resolved.
          expect(data.clocks.some((c) => !c.valid)).toBe(true);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 3: Render is pure and stable ────────────────────────────────────

describe('Feature: new-widgets, Property 3: Render is pure and stable', () => {
  /**
   * **Validates: Requirements 3.7, 3.8, 3.9, 3.10, 3.11**
   *
   * render(data) === render(data) for arbitrary valid data objects.
   */
  it('render(data) equals render(data) for arbitrary data', () => {
    fc.assert(
      fc.property(worldClocksDataArb, (data) => {
        const config: WorldClocksConfig = {
          clocks: [],
          displayStyle: data.displayStyle,
        };
        expect(worldClocksProvider.render(data, config)).toBe(
          worldClocksProvider.render(data, config),
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 5: Empty-collection guard ───────────────────────────────────────

describe('Feature: new-widgets, Property 5: Empty-collection guard', () => {
  /**
   * **Validates: Requirements 3.12**
   *
   * An empty (or missing) clocks collection always throws, regardless of the
   * other display toggles.
   */
  it('empty clocks always throws', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          displayStyle: fc.option(displayStyleArb, { nil: undefined }),
          showOffset: fc.option(fc.boolean(), { nil: undefined }),
          showDate: fc.option(fc.boolean(), { nil: undefined }),
          showSeconds: fc.option(fc.boolean(), { nil: undefined }),
        }),
        async (opts) => {
          const config: WorldClocksConfig = { clocks: [], ...opts };
          await expect(worldClocksProvider.fetch(config, ctxOf())).rejects.toThrow();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 8: Home-clock offset reference ──────────────────────────────────

describe('Feature: new-widgets, Property 8: Home-clock offset reference', () => {
  /**
   * **Validates: Requirements 3.4, 3.9**
   *
   * The resolved Home_Clock always has undefined offsetLabel/dayRelative; every
   * other valid clock has a defined offsetLabel and dayRelative.
   */
  it('home clock carries no offset; every other valid clock carries one', async () => {
    vi.setSystemTime(new Date('2025-06-15T12:00:00Z'));

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...VALID_ZONES), { minLength: 1, maxLength: 6 }),
        // Index of the clock to flag as home (may exceed length → first wins).
        fc.nat({ max: 6 }),
        async (zones, homeFlagIndex) => {
          const config: WorldClocksConfig = {
            clocks: zones.map((tz, i) => ({
              label: `c${i}`,
              timezone: tz,
              isHome: i === homeFlagIndex,
            })),
          };

          const data = await worldClocksProvider.fetch(config, ctxOf());

          // Exactly one home clock; it is the first flagged, else the first clock.
          const expectedHome =
            homeFlagIndex < zones.length ? homeFlagIndex : 0;
          const homeClocks = data.clocks.filter((c) => c.isHome);
          expect(homeClocks.length).toBe(1);
          expect(data.clocks[expectedHome]!.isHome).toBe(true);

          data.clocks.forEach((clock, i) => {
            if (i === expectedHome) {
              expect(clock.offsetLabel).toBeUndefined();
              expect(clock.dayRelative).toBeUndefined();
            } else {
              expect(clock.offsetLabel).toBeDefined();
              expect(clock.dayRelative).toBeDefined();
            }
          });
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
