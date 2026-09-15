import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  geocodeCity,
  GeocodingUpstreamError,
  InvalidQueryError,
} from './service.js';

describe('geocodeCity', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function stubFetch(body: unknown, ok = true, status = 200): typeof globalThis.fetch {
    return vi.fn(async () => ({
      ok,
      status,
      json: async () => body,
    })) as unknown as typeof globalThis.fetch;
  }

  it('rejects queries shorter than the minimum length', async () => {
    await expect(geocodeCity('a')).rejects.toBeInstanceOf(InvalidQueryError);
    await expect(geocodeCity('   ')).rejects.toBeInstanceOf(InvalidQueryError);
  });

  it('maps Nominatim entries to normalized results', async () => {
    globalThis.fetch = stubFetch([
      { display_name: 'Raleigh, North Carolina, United States', lat: '35.7796', lon: '-78.6382' },
      { display_name: 'Budaka, Florida, USA', lat: '30.0', lon: '-85.0' },
    ]);

    const results = await geocodeCity('Raleigh');

    expect(results).toEqual([
      { displayName: 'Raleigh, North Carolina, United States', lat: 35.7796, lon: -78.6382 },
      { displayName: 'Budaka, Florida, USA', lat: 30.0, lon: -85.0 },
    ]);
  });

  it('sends a descriptive User-Agent (Nominatim policy) and the trimmed query', async () => {
    const fetchMock = stubFetch([]);
    globalThis.fetch = fetchMock;

    await geocodeCity('  Milan  ');

    const call = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call).toBeDefined();
    const [url, init] = call as [string, RequestInit];
    expect(String(url)).toContain('q=Milan');
    expect(init.headers).toMatchObject({
      'User-Agent': expect.stringContaining('epaper-dashboard'),
    });
  });

  it('drops entries with missing or out-of-range coordinates', async () => {
    globalThis.fetch = stubFetch([
      { display_name: 'Valid', lat: '10', lon: '20' },
      { display_name: 'No coords' },
      { display_name: 'Bad lat', lat: '999', lon: '20' },
      { lat: '10', lon: '20' }, // no display_name
    ]);

    const results = await geocodeCity('anywhere');

    expect(results).toEqual([{ displayName: 'Valid', lat: 10, lon: 20 }]);
  });

  it('caps results at the limit of 5', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      display_name: `Place ${i}`,
      lat: String(i),
      lon: String(i),
    }));
    globalThis.fetch = stubFetch(many);

    const results = await geocodeCity('place');

    expect(results).toHaveLength(5);
  });

  it('returns [] when the payload is not an array', async () => {
    globalThis.fetch = stubFetch({ error: 'unexpected' });
    await expect(geocodeCity('somewhere')).resolves.toEqual([]);
  });

  it('throws GeocodingUpstreamError on a non-ok response', async () => {
    globalThis.fetch = stubFetch(null, false, 503);
    await expect(geocodeCity('somewhere')).rejects.toBeInstanceOf(GeocodingUpstreamError);
  });

  it('throws GeocodingUpstreamError when fetch rejects', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof globalThis.fetch;

    await expect(geocodeCity('somewhere')).rejects.toBeInstanceOf(GeocodingUpstreamError);
  });
});
