import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import {
  homeAssistantProvider,
  resolveConnection,
  resolveBooleanState,
  resolveIcon,
  type HomeAssistantConfig,
  type HomeAssistantData,
  type HAEntityState,
} from './homeAssistant.js';
import { strings, type Language } from './i18n.js';
import type { ProviderContext } from './types.js';

// ─── Shared helpers / arbitraries ───────────────────────────────────────────

const NUM_RUNS = 100;

const languageArb: fc.Arbitrary<Language> = fc.constantFrom('en', 'it');

function ctxFor(language: Language): ProviderContext {
  return { timezone: 'UTC', unitSystem: 'metric', language, locale: language };
}

/** Builds a JSON `Response` for a successful `GET /api/states/{id}`. */
function stateResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** A 404 with no body, matching what HA returns for an unknown entity. */
function notFoundResponse(): Response {
  return new Response('', { status: 404, statusText: 'Not Found' });
}

// ─── Example: connection resolution ─────────────────────────────────────────

describe('resolveConnection', () => {
  it('returns baseUrl + token when both present', () => {
    const conn = resolveConnection({
      baseUrl: 'http://ha.local:8123',
      token: 'abc',
      entities: [],
    });
    expect(conn).toEqual({ baseUrl: 'http://ha.local:8123', token: 'abc' });
  });

  it('throws naming baseUrl when it is missing', () => {
    expect(() => resolveConnection({ baseUrl: '', token: 'abc', entities: [] })).toThrow(/baseUrl/);
  });

  it('throws naming token when it is missing', () => {
    expect(() =>
      resolveConnection({ baseUrl: 'http://ha.local:8123', token: '', entities: [] }),
    ).toThrow(/token/);
  });

  it('throws (naming baseUrl first) when both are missing', () => {
    expect(() => resolveConnection({ baseUrl: '', token: '', entities: [] })).toThrow(/baseUrl/);
  });
});

// ─── Example: boolean-state resolution ──────────────────────────────────────

describe('resolveBooleanState', () => {
  it('maps active values to true', () => {
    for (const v of ['on', 'open', 'home', 'locked', 'true']) {
      expect(resolveBooleanState(v)).toBe(true);
    }
  });

  it('maps inactive values to false', () => {
    for (const v of ['off', 'closed', 'away', 'unlocked', 'false']) {
      expect(resolveBooleanState(v)).toBe(false);
    }
  });

  it('is case-insensitive and trims', () => {
    expect(resolveBooleanState('  ON ')).toBe(true);
    expect(resolveBooleanState('Off')).toBe(false);
  });

  it('returns undefined for non-boolean states', () => {
    expect(resolveBooleanState('21.5')).toBeUndefined();
    expect(resolveBooleanState('idle')).toBeUndefined();
    expect(resolveBooleanState('')).toBeUndefined();
  });
});

// ─── Example: icon resolution ───────────────────────────────────────────────

describe('resolveIcon', () => {
  it('prefers an explicit override', () => {
    expect(resolveIcon('sensor.temp', 'bolt')).toBe('bolt');
  });

  it('trims an override and ignores a blank one', () => {
    expect(resolveIcon('light.kitchen', '  star ')).toBe('star');
    expect(resolveIcon('light.kitchen', '   ')).toBe('lightbulb');
  });

  it('falls back to a domain default', () => {
    expect(resolveIcon('light.kitchen')).toBe('lightbulb');
    expect(resolveIcon('lock.front_door')).toBe('lock');
  });

  it('falls back to the generic icon for an unknown domain', () => {
    expect(resolveIcon('unknown_domain.thing')).toBe('sensors');
    expect(resolveIcon('no_dot_here')).toBe('sensors');
  });
});

// ─── Example: fetch() behavior ──────────────────────────────────────────────

describe('homeAssistantProvider.fetch', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('throws before any network call when entities is empty', async () => {
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof globalThis.fetch;
    await expect(
      homeAssistantProvider.fetch(
        { baseUrl: 'http://ha.local:8123', token: 'abc', entities: [] },
        ctxFor('en'),
      ),
    ).rejects.toThrow(/at least one entity/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('throws (without network) when the connection is incomplete', async () => {
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof globalThis.fetch;
    await expect(
      homeAssistantProvider.fetch(
        { baseUrl: '', token: 'abc', entities: [{ entityId: 'light.kitchen' }] },
        ctxFor('en'),
      ),
    ).rejects.toThrow(/baseUrl/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('resolves name/unit/booleanState/icon on success and sends a bearer token', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      const headers = new Headers(init?.headers);
      seen.push({ url: urlStr, auth: headers.get('Authorization') });
      return stateResponse({
        entity_id: 'sensor.temp',
        state: '21.5',
        attributes: { friendly_name: 'Living Room', unit_of_measurement: '°C' },
      });
    }) as unknown as typeof globalThis.fetch;

    const data = await homeAssistantProvider.fetch(
      {
        baseUrl: 'http://ha.local:8123/',
        token: 'tok123',
        entities: [{ entityId: 'sensor.temp' }],
      },
      ctxFor('en'),
    );

    expect(data.entities).toHaveLength(1);
    const e = data.entities[0]!;
    expect(e).toMatchObject({
      entityId: 'sensor.temp',
      name: 'Living Room',
      state: '21.5',
      unit: '°C',
      available: true,
      icon: 'sensors',
    });
    expect(e.booleanState).toBeUndefined();
    // Bearer header + trailing slash on baseUrl normalized.
    expect(seen[0]!.auth).toBe('Bearer tok123');
    expect(seen[0]!.url).toBe('http://ha.local:8123/api/states/sensor.temp');
  });

  it('prefers the config label over friendly_name', async () => {
    globalThis.fetch = vi.fn(async () =>
      stateResponse({
        entity_id: 'light.kitchen',
        state: 'on',
        attributes: { friendly_name: 'Kitchen Light' },
      }),
    ) as unknown as typeof globalThis.fetch;

    const data = await homeAssistantProvider.fetch(
      {
        baseUrl: 'http://ha.local:8123',
        token: 'tok',
        entities: [{ entityId: 'light.kitchen', label: 'My Lamp' }],
      },
      ctxFor('en'),
    );
    expect(data.entities[0]!.name).toBe('My Lamp');
    expect(data.entities[0]!.booleanState).toBe(true);
  });

  it('maps a 404 to an unavailable entity without failing the widget', async () => {
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('missing.entity')) return notFoundResponse();
      return stateResponse({ entity_id: 'light.kitchen', state: 'off' });
    }) as unknown as typeof globalThis.fetch;

    const data = await homeAssistantProvider.fetch(
      {
        baseUrl: 'http://ha.local:8123',
        token: 'tok',
        entities: [{ entityId: 'light.kitchen' }, { entityId: 'missing.entity' }],
      },
      ctxFor('en'),
    );

    expect(data.entities).toHaveLength(2);
    expect(data.entities[0]!.available).toBe(true);
    expect(data.entities[1]!.available).toBe(false);
    expect(data.entities[1]!.entityId).toBe('missing.entity');
  });

  it('maps the HA state "unavailable" to an unavailable entity, like a 404', async () => {
    globalThis.fetch = vi.fn(async () =>
      stateResponse({
        entity_id: 'sensor.offline',
        state: 'unavailable',
        attributes: { unit_of_measurement: '°C', friendly_name: 'Offline' },
      }),
    ) as unknown as typeof globalThis.fetch;

    const data = await homeAssistantProvider.fetch(
      {
        baseUrl: 'http://ha.local:8123',
        token: 'tok',
        entities: [{ entityId: 'sensor.offline' }],
      },
      ctxFor('it'),
    );

    expect(data.entities[0]!.available).toBe(false);
    expect(data.entities[0]!.name).toBe('Offline');
    expect(homeAssistantProvider.render(data, {} as never)).toContain('Non disponibile');
  });

  it('throws on a non-404 non-2xx status', async () => {
    globalThis.fetch = vi.fn(
      async () => new Response('nope', { status: 500, statusText: 'Server Error' }),
    ) as unknown as typeof globalThis.fetch;

    await expect(
      homeAssistantProvider.fetch(
        {
          baseUrl: 'http://ha.local:8123',
          token: 'tok',
          entities: [{ entityId: 'sensor.temp' }],
        },
        ctxFor('en'),
      ),
    ).rejects.toThrow(/500/);
  });

  it('throws on a network/transport error', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;

    await expect(
      homeAssistantProvider.fetch(
        {
          baseUrl: 'http://ha.local:8123',
          token: 'tok',
          entities: [{ entityId: 'sensor.temp' }],
        },
        ctxFor('en'),
      ),
    ).rejects.toThrow(/ECONNREFUSED/);
  });

  it('bakes the localized unavailable label from ctx.language', async () => {
    globalThis.fetch = vi.fn(async () => notFoundResponse()) as unknown as typeof globalThis.fetch;

    const dataIt = await homeAssistantProvider.fetch(
      { baseUrl: 'http://ha.local:8123', token: 'tok', entities: [{ entityId: 'x.y' }] },
      ctxFor('it'),
    );
    expect(dataIt.labels.unavailable).toBe(strings('it').homeAssistantUnavailable);

    const dataEn = await homeAssistantProvider.fetch(
      { baseUrl: 'http://ha.local:8123', token: 'tok', entities: [{ entityId: 'x.y' }] },
      ctxFor('en'),
    );
    expect(dataEn.labels.unavailable).toBe(strings('en').homeAssistantUnavailable);
  });
});

// ─── Example: render() output + escaping ────────────────────────────────────

describe('homeAssistantProvider.render', () => {
  const config: HomeAssistantConfig = {
    baseUrl: 'http://ha.local:8123',
    token: 'tok',
    entities: [],
  };

  function baseData(entities: HAEntityState[]): HomeAssistantData {
    return {
      entities,
      generatedAt: '2025-01-01T00:00:00.000Z',
      labels: { unavailable: 'Unavailable' },
    };
  }

  it('renders name, value and unit for a plain entity', () => {
    const html = homeAssistantProvider.render(
      baseData([
        {
          entityId: 'sensor.temp',
          name: 'Living Room',
          state: '21.5',
          unit: '°C',
          available: true,
          icon: 'sensors',
        },
      ]),
      config,
    );
    expect(html).toContain('Living Room');
    expect(html).toContain('21.5 °C');
    expect(html).toContain('sensors');
  });

  it('shows the unavailable label for an unavailable entity', () => {
    const html = homeAssistantProvider.render(
      baseData([
        { entityId: 'x.y', name: 'Missing', state: '', available: false, icon: 'sensors' },
      ]),
      config,
    );
    expect(html).toContain('Unavailable');
  });

  it('renders filled vs outline icon for boolean on/off entities', () => {
    const on = homeAssistantProvider.render(
      baseData([
        {
          entityId: 'light.k',
          name: 'K',
          state: 'on',
          available: true,
          booleanState: true,
          icon: 'lightbulb',
        },
      ]),
      config,
    );
    const off = homeAssistantProvider.render(
      baseData([
        {
          entityId: 'light.k',
          name: 'K',
          state: 'off',
          available: true,
          booleanState: false,
          icon: 'lightbulb',
        },
      ]),
      config,
    );
    expect(on).toContain("'FILL' 1");
    expect(off).toContain("'FILL' 0");
  });

  it('escapes HTML in all text fields', () => {
    const html = homeAssistantProvider.render(
      baseData([
        {
          entityId: 'sensor.evil',
          name: '<b>Name</b>',
          state: '<script>x</script>',
          unit: '"&<>',
          available: true,
          icon: '<i>icon</i>',
        },
      ]),
      config,
    );
    expect(html).not.toContain('<b>Name</b>');
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;b&gt;Name&lt;/b&gt;');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&quot;&amp;&lt;&gt;');
  });
});

// ─── Property 1: Connection resolution is total ─────────────────────────────

describe('Feature: new-widgets, Property 1: Connection resolution is total', () => {
  // Arbitrary configs where baseUrl/token are each either a non-empty string,
  // an empty string, or absent — the whole present/missing space.
  const maybeString = fc.oneof(
    fc.constant(undefined),
    fc.constant(''),
    fc.string({ minLength: 1, maxLength: 40 }),
  );

  const configArb: fc.Arbitrary<HomeAssistantConfig> = fc
    .record({ baseUrl: maybeString, token: maybeString })
    .map(({ baseUrl, token }) => ({
      // Cast: exercise the missing-field paths that resolveConnection guards.
      baseUrl: baseUrl as string,
      token: token as string,
      entities: [],
    }));

  it('either returns a valid {baseUrl, token} or throws a typed error naming the missing field', () => {
    fc.assert(
      fc.property(configArb, (config) => {
        if (config.baseUrl && config.token) {
          const conn = resolveConnection(config);
          expect(conn).toEqual({ baseUrl: config.baseUrl, token: config.token });
          return;
        }
        // A missing field must throw, and the message must name the first
        // missing field (baseUrl takes precedence over token).
        let thrown: unknown;
        try {
          resolveConnection(config);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(Error);
        const message = (thrown as Error).message;
        if (!config.baseUrl) {
          expect(message).toMatch(/baseUrl/);
        } else {
          expect(message).toMatch(/token/);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 2: One failing item does not fail the widget ──────────────────

describe('Feature: new-widgets, Property 2: One failing item does not fail the widget', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // An entity that either responds ok (200) or is missing (404).
  const entityArb = fc.record({
    id: fc.stringMatching(/^[a-z_]{1,10}\.[a-z0-9_]{1,12}$/).filter((s) => s.includes('.')),
    ok: fc.boolean(),
  });

  it('a mix of ok/404 entities yields data with unavailable entries, never throwing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(entityArb, { minLength: 1, maxLength: 8 }),
        languageArb,
        async (specs, language) => {
          // Deduplicate ids so each maps to a single deterministic outcome.
          const byId = new Map<string, boolean>();
          for (const { id, ok } of specs) {
            if (!byId.has(id)) byId.set(id, ok);
          }
          const uniqueSpecs = [...byId.entries()].map(([id, ok]) => ({ id, ok }));

          globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
            const urlStr = typeof url === 'string' ? url : url.toString();
            const match = uniqueSpecs.find((s) =>
              urlStr.endsWith(`/api/states/${encodeURIComponent(s.id)}`),
            );
            if (match && !match.ok) return notFoundResponse();
            const id = match?.id ?? 'sensor.unknown';
            return stateResponse({ entity_id: id, state: 'on' });
          }) as unknown as typeof globalThis.fetch;

          const data = await homeAssistantProvider.fetch(
            {
              baseUrl: 'http://ha.local:8123',
              token: 'tok',
              entities: uniqueSpecs.map((s) => ({ entityId: s.id })),
            },
            ctxFor(language),
          );

          // One resolved entity per configured entity, in order.
          expect(data.entities).toHaveLength(uniqueSpecs.length);
          for (let i = 0; i < uniqueSpecs.length; i++) {
            const spec = uniqueSpecs[i]!;
            const resolved = data.entities[i]!;
            expect(resolved.entityId).toBe(spec.id);
            expect(resolved.available).toBe(spec.ok);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 7: Boolean-state contrast ─────────────────────────────────────

describe('Feature: new-widgets, Property 7: Boolean-state contrast', () => {
  const config: HomeAssistantConfig = {
    baseUrl: 'http://ha.local:8123',
    token: 'tok',
    entities: [],
  };

  const iconArb = fc.constantFrom('lightbulb', 'toggle_on', 'lock', 'blinds', 'sensors');
  const nameArb = fc.string({ maxLength: 20 });

  it('boolean entities render distinguishable filled vs outline icons', () => {
    fc.assert(
      fc.property(iconArb, nameArb, (icon, name) => {
        const mk = (booleanState: boolean): HomeAssistantData => ({
          entities: [
            {
              entityId: 'light.k',
              name,
              state: booleanState ? 'on' : 'off',
              available: true,
              booleanState,
              icon,
            },
          ],
          generatedAt: '2025-01-01T00:00:00.000Z',
          labels: { unavailable: 'Unavailable' },
        });

        const onHtml = homeAssistantProvider.render(mk(true), config);
        const offHtml = homeAssistantProvider.render(mk(false), config);

        // The active (filled) and inactive (outline) renders must differ, and
        // carry the opposite ends of the Material Symbols FILL axis.
        expect(onHtml).not.toBe(offHtml);
        expect(onHtml).toContain("'FILL' 1");
        expect(offHtml).toContain("'FILL' 0");
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
