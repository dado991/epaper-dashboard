import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import {
  financeProvider,
  type FinanceConfig,
  type FinanceData,
  type QuoteData,
} from './finance.js';
import { strings, type Language } from './i18n.js';
import type { ProviderContext } from './types.js';

// ─── Shared helpers / arbitraries ───────────────────────────────────────────

const NUM_RUNS = 100;

const languageArb: fc.Arbitrary<Language> = fc.constantFrom('en', 'it');

function ctxFor(language: Language): ProviderContext {
  return { timezone: 'UTC', unitSystem: 'metric', language, locale: language };
}

/**
 * Builds a JSON `Response` for the batch-quote endpoint given a list of
 * `quoteResponse.result[]` entries.
 */
function quoteResponse(results: unknown[], status = 200): Response {
  return new Response(JSON.stringify({ quoteResponse: { result: results } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ─── Example: fetch() batch quote parsing ───────────────────────────────────

describe('financeProvider.fetch', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('issues a single deduped batch request with the symbols param and X-API-KEY header', async () => {
    const seen: { url: string; apiKey: string | null }[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      const headers = new Headers(init?.headers);
      seen.push({ url: urlStr, apiKey: headers.get('X-API-KEY') });
      return quoteResponse([
        {
          symbol: 'AAPL',
          regularMarketPrice: 190.5,
          currency: 'USD',
          regularMarketChange: 1.25,
          regularMarketChangePercent: 0.66,
          shortName: 'Apple Inc.',
        },
      ]);
    }) as unknown as typeof globalThis.fetch;

    const data = await financeProvider.fetch(
      {
        apiKey: 'key123',
        // AAPL twice → deduped into a single symbol in one request.
        holdings: [{ symbol: 'AAPL' }, { symbol: 'AAPL', label: 'Apple Dup' }],
      },
      ctxFor('en'),
    );

    // Exactly one batch request.
    expect(seen).toHaveLength(1);
    expect(seen[0]!.apiKey).toBe('key123');
    expect(seen[0]!.url).toContain('/v6/finance/quote');
    expect(seen[0]!.url).toContain('symbols=AAPL');
    // Only one occurrence of the symbol in the URL (deduped).
    expect(seen[0]!.url.match(/AAPL/g)).toHaveLength(1);

    // Both holdings resolve from the single result.
    expect(data.quotes).toHaveLength(2);
    expect(data.quotes[0]).toMatchObject({
      symbol: 'AAPL',
      name: 'Apple Inc.',
      available: true,
      price: 190.5,
      currency: 'USD',
      change: 1.25,
      changePercent: 0.66,
    });
    // The label overrides the resolved name.
    expect(data.quotes[1]!.name).toBe('Apple Dup');
  });

  it('marks an unresolved symbol as unavailable without failing the widget', async () => {
    globalThis.fetch = vi.fn(async () =>
      quoteResponse([
        { symbol: 'AAPL', regularMarketPrice: 100, currency: 'USD', shortName: 'Apple' },
      ]),
    ) as unknown as typeof globalThis.fetch;

    const data = await financeProvider.fetch(
      { apiKey: 'k', holdings: [{ symbol: 'AAPL' }, { symbol: 'NOPE.XX' }] },
      ctxFor('en'),
    );

    expect(data.quotes).toHaveLength(2);
    expect(data.quotes[0]!.available).toBe(true);
    expect(data.quotes[1]).toMatchObject({
      symbol: 'NOPE.XX',
      name: 'NOPE.XX',
      available: false,
    });
    expect(data.quotes[1]!.price).toBeUndefined();
  });

  it('computes wallet total over quantified+resolved holdings in a single currency', async () => {
    globalThis.fetch = vi.fn(async () =>
      quoteResponse([
        { symbol: 'AAPL', regularMarketPrice: 100, currency: 'USD', shortName: 'Apple' },
        { symbol: 'MSFT', regularMarketPrice: 200, currency: 'USD', shortName: 'Microsoft' },
      ]),
    ) as unknown as typeof globalThis.fetch;

    const data = await financeProvider.fetch(
      {
        apiKey: 'k',
        holdings: [
          { symbol: 'AAPL', quantity: 2 }, // 200
          { symbol: 'MSFT', quantity: 3 }, // 600
        ],
      },
      ctxFor('en'),
    );

    expect(data.walletTotal).toBe(800);
    expect(data.walletCurrency).toBe('USD');
    expect(data.walletMixedCurrency).toBe(false);
  });

  it('flags mixed currency and omits a single walletCurrency', async () => {
    globalThis.fetch = vi.fn(async () =>
      quoteResponse([
        { symbol: 'AAPL', regularMarketPrice: 100, currency: 'USD', shortName: 'Apple' },
        { symbol: 'VWCE.MI', regularMarketPrice: 100, currency: 'EUR', shortName: 'Vanguard' },
      ]),
    ) as unknown as typeof globalThis.fetch;

    const data = await financeProvider.fetch(
      {
        apiKey: 'k',
        holdings: [
          { symbol: 'AAPL', quantity: 1 },
          { symbol: 'VWCE.MI', quantity: 1 },
        ],
      },
      ctxFor('en'),
    );

    expect(data.walletTotal).toBe(200);
    expect(data.walletMixedCurrency).toBe(true);
    expect(data.walletCurrency).toBeUndefined();
  });

  it('gates the wallet on quantity AND resolved price, and excludes unavailable holdings', async () => {
    globalThis.fetch = vi.fn(async () =>
      quoteResponse([
        // Resolved + will be given a quantity → contributes.
        { symbol: 'AAPL', regularMarketPrice: 100, currency: 'USD', shortName: 'Apple' },
        // Resolved but no quantity → excluded.
        { symbol: 'MSFT', regularMarketPrice: 200, currency: 'USD', shortName: 'Microsoft' },
        // Resolved but no price → excluded even with a quantity.
        { symbol: 'NOPX', currency: 'USD', shortName: 'NoPrice' },
        // NOTE: TSLA is unresolved (absent) but has a quantity → excluded.
      ]),
    ) as unknown as typeof globalThis.fetch;

    const data = await financeProvider.fetch(
      {
        apiKey: 'k',
        holdings: [
          { symbol: 'AAPL', quantity: 5 }, // 500, contributes
          { symbol: 'MSFT' }, // resolved, no qty → excluded
          { symbol: 'NOPX', quantity: 10 }, // resolved, no price → excluded
          { symbol: 'TSLA', quantity: 4 }, // unavailable → excluded
        ],
      },
      ctxFor('en'),
    );

    expect(data.quotes[3]!.available).toBe(false);
    expect(data.walletTotal).toBe(500);
    expect(data.walletCurrency).toBe('USD');
    expect(data.walletMixedCurrency).toBe(false);
  });

  it('leaves walletTotal absent when no holding has a quantity', async () => {
    globalThis.fetch = vi.fn(async () =>
      quoteResponse([
        { symbol: 'AAPL', regularMarketPrice: 100, currency: 'USD', shortName: 'Apple' },
      ]),
    ) as unknown as typeof globalThis.fetch;

    const data = await financeProvider.fetch(
      { apiKey: 'k', holdings: [{ symbol: 'AAPL' }] },
      ctxFor('en'),
    );

    expect(data.walletTotal).toBeUndefined();
    expect(data.walletCurrency).toBeUndefined();
    expect(data.walletMixedCurrency).toBe(false);
  });

  it('throws before any network call when the API key is missing', async () => {
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof globalThis.fetch;
    await expect(
      financeProvider.fetch(
        { apiKey: '', holdings: [{ symbol: 'AAPL' }] },
        ctxFor('en'),
      ),
    ).rejects.toThrow(/API key/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('throws before any network call when holdings is empty', async () => {
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof globalThis.fetch;
    await expect(
      financeProvider.fetch({ apiKey: 'k', holdings: [] }, ctxFor('en')),
    ).rejects.toThrow(/at least one holding/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('throws on a non-2xx status', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response('nope', { status: 429, statusText: 'Too Many Requests' }),
    ) as unknown as typeof globalThis.fetch;

    await expect(
      financeProvider.fetch({ apiKey: 'k', holdings: [{ symbol: 'AAPL' }] }, ctxFor('en')),
    ).rejects.toThrow(/429/);
  });

  it('throws on a network/transport error', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof globalThis.fetch;

    await expect(
      financeProvider.fetch({ apiKey: 'k', holdings: [{ symbol: 'AAPL' }] }, ctxFor('en')),
    ).rejects.toThrow(/ECONNREFUSED/);
  });

  it('bakes the localized labels from ctx.language', async () => {
    globalThis.fetch = vi.fn(async () =>
      quoteResponse([{ symbol: 'AAPL', regularMarketPrice: 1, currency: 'USD' }]),
    ) as unknown as typeof globalThis.fetch;

    const dataIt = await financeProvider.fetch(
      { apiKey: 'k', holdings: [{ symbol: 'AAPL', quantity: 1 }] },
      ctxFor('it'),
    );
    expect(dataIt.labels.unavailable).toBe(strings('it').financeUnavailable);
    expect(dataIt.labels.wallet).toBe(strings('it').financeWallet);
    expect(dataIt.labels.mixedCurrency).toBe(strings('it').financeMixedCurrency);
  });
});

// ─── Example: render() output + escaping ────────────────────────────────────

describe('financeProvider.render', () => {
  const config: FinanceConfig = { apiKey: 'k', holdings: [] };

  function baseData(quotes: QuoteData[], extra: Partial<FinanceData> = {}): FinanceData {
    return {
      quotes,
      walletMixedCurrency: false,
      generatedAt: '2025-01-01T00:00:00.000Z',
      labels: { unavailable: 'Unavailable', wallet: 'Wallet', mixedCurrency: 'Mixed currencies' },
      ...extra,
    };
  }

  it('renders an up glyph and + sign for a positive change (no color reliance)', () => {
    const html = financeProvider.render(
      baseData([
        {
          symbol: 'AAPL',
          name: 'Apple',
          available: true,
          price: 190.5,
          currency: 'USD',
          change: 1.25,
          changePercent: 0.66,
        },
      ]),
      config,
    );
    expect(html).toContain('Apple');
    expect(html).toContain('190.50');
    expect(html).toContain('USD');
    expect(html).toContain('\u25B2'); // ▲
    expect(html).toContain('+1.25');
    // No color styling drives direction.
    expect(html).not.toContain('color:');
  });

  it('renders a down glyph and - sign for a negative change', () => {
    const html = financeProvider.render(
      baseData([
        {
          symbol: 'MSFT',
          name: 'Microsoft',
          available: true,
          price: 200,
          currency: 'USD',
          change: -3.4,
          changePercent: -1.5,
        },
      ]),
      config,
    );
    expect(html).toContain('\u25BC'); // ▼
    expect(html).toContain('-3.40');
    // The change is shown as an absolute value behind the explicit sign.
    expect(html).not.toContain('--3.40');
  });

  it('shows the unavailable label for an unavailable holding', () => {
    const html = financeProvider.render(
      baseData([{ symbol: 'NOPE', name: 'NOPE', available: false }]),
      config,
    );
    expect(html).toContain('Unavailable');
  });

  it('renders the wallet footer with the currency when unmixed', () => {
    const html = financeProvider.render(
      baseData([{ symbol: 'AAPL', name: 'Apple', available: true, price: 100, currency: 'USD' }], {
        walletTotal: 800,
        walletCurrency: 'USD',
        walletMixedCurrency: false,
      }),
      config,
    );
    expect(html).toContain('Wallet');
    expect(html).toContain('800.00');
    expect(html).toContain('USD');
    expect(html).not.toContain('Mixed currencies');
  });

  it('renders the wallet footer with the mixed-currency notice when flagged', () => {
    const html = financeProvider.render(
      baseData([{ symbol: 'AAPL', name: 'Apple', available: true, price: 100, currency: 'USD' }], {
        walletTotal: 200,
        walletMixedCurrency: true,
      }),
      config,
    );
    expect(html).toContain('Wallet');
    expect(html).toContain('200.00');
    expect(html).toContain('Mixed currencies');
  });

  it('omits the wallet footer when walletTotal is absent', () => {
    const html = financeProvider.render(
      baseData([{ symbol: 'AAPL', name: 'Apple', available: true, price: 100, currency: 'USD' }]),
      config,
    );
    expect(html).not.toContain('Wallet');
  });

  it('escapes HTML in all text fields', () => {
    const html = financeProvider.render(
      baseData([
        {
          symbol: 'X',
          name: '<b>Evil</b>',
          available: true,
          price: 1,
          currency: '"&<>',
        },
      ]),
      config,
    );
    expect(html).not.toContain('<b>Evil</b>');
    expect(html).toContain('&lt;b&gt;Evil&lt;/b&gt;');
    expect(html).toContain('&quot;&amp;&lt;&gt;');
  });
});

// ─── Property 1: Connection resolution is total ─────────────────────────────

describe('Feature: new-widgets, Property 1: Connection resolution is total', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // apiKey is either non-empty, empty, whitespace-only, or absent — the whole
  // present/missing space.
  const maybeKey = fc.oneof(
    fc.constant(undefined),
    fc.constant(''),
    fc.constant('   '),
    fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
  );

  it('a missing/empty key always throws before any network call; a present key proceeds', async () => {
    await fc.assert(
      fc.asyncProperty(maybeKey, languageArb, async (apiKey, language) => {
        const spy = vi.fn(async () =>
          quoteResponse([{ symbol: 'AAPL', regularMarketPrice: 1, currency: 'USD' }]),
        );
        globalThis.fetch = spy as unknown as typeof globalThis.fetch;

        const config: FinanceConfig = {
          apiKey: apiKey as string,
          holdings: [{ symbol: 'AAPL' }],
        };

        if (apiKey && apiKey.trim().length > 0) {
          // A present key must proceed to the network.
          const data = await financeProvider.fetch(config, ctxFor(language));
          expect(data.quotes).toHaveLength(1);
          expect(spy).toHaveBeenCalledTimes(1);
        } else {
          // A missing/empty key must throw before any network call.
          let thrown: unknown;
          try {
            await financeProvider.fetch(config, ctxFor(language));
          } catch (err) {
            thrown = err;
          }
          expect(thrown).toBeInstanceOf(Error);
          expect((thrown as Error).message).toMatch(/API key/);
          expect(spy).not.toHaveBeenCalled();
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

  // A holding whose symbol either resolves (ok) or not.
  const holdingArb = fc.record({
    symbol: fc.stringMatching(/^[A-Z]{1,6}(\.[A-Z]{1,3})?$/),
    ok: fc.boolean(),
  });

  it('a mix of resolved/unresolved symbols yields available/unavailable entries, never throwing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(holdingArb, { minLength: 1, maxLength: 8 }),
        languageArb,
        async (specs, language) => {
          // Dedupe symbols so each maps to a single deterministic outcome.
          const bySymbol = new Map<string, boolean>();
          for (const { symbol, ok } of specs) {
            if (!bySymbol.has(symbol)) bySymbol.set(symbol, ok);
          }
          const uniqueSpecs = [...bySymbol.entries()].map(([symbol, ok]) => ({ symbol, ok }));

          // Only the "ok" symbols come back in the batch result.
          const results = uniqueSpecs
            .filter((s) => s.ok)
            .map((s) => ({
              symbol: s.symbol,
              regularMarketPrice: 10,
              currency: 'USD',
              shortName: `${s.symbol} Co`,
            }));

          globalThis.fetch = vi.fn(async () =>
            quoteResponse(results),
          ) as unknown as typeof globalThis.fetch;

          const data = await financeProvider.fetch(
            {
              apiKey: 'k',
              holdings: uniqueSpecs.map((s) => ({ symbol: s.symbol })),
            },
            ctxFor(language),
          );

          expect(data.quotes).toHaveLength(uniqueSpecs.length);
          for (let i = 0; i < uniqueSpecs.length; i++) {
            const spec = uniqueSpecs[i]!;
            const resolved = data.quotes[i]!;
            expect(resolved.symbol).toBe(spec.symbol);
            expect(resolved.available).toBe(spec.ok);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 4: Wallet total correctness ───────────────────────────────────

describe('Feature: new-widgets, Property 4: Wallet total correctness', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // A holding spec: a unique symbol, an optional quantity, a resolved price,
  // whether the symbol resolves, and a currency.
  const holdingSpecArb = fc.record({
    quantity: fc.oneof(
      fc.constant(undefined),
      fc.integer({ min: 1, max: 1000 }),
    ),
    price: fc.integer({ min: 1, max: 100_000 }).map((n) => n / 100), // 0.01..1000.00
    resolves: fc.boolean(),
  });

  it('walletTotal (single currency) equals the sum of quantity*price over available+quantified holdings', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(holdingSpecArb, { minLength: 1, maxLength: 10 }),
        languageArb,
        async (specs, language) => {
          // Assign each spec a unique symbol; single currency (USD) here.
          const holdings = specs.map((s, i) => ({
            symbol: `SYM${i}`,
            quantity: s.quantity,
          }));

          const results = specs
            .map((s, i) => ({ s, i }))
            .filter(({ s }) => s.resolves)
            .map(({ s, i }) => ({
              symbol: `SYM${i}`,
              regularMarketPrice: s.price,
              currency: 'USD',
            }));

          globalThis.fetch = vi.fn(async () =>
            quoteResponse(results),
          ) as unknown as typeof globalThis.fetch;

          const data = await financeProvider.fetch(
            { apiKey: 'k', holdings },
            ctxFor(language),
          );

          // Reference: sum over holdings that resolve AND have a quantity.
          const contributing = specs.filter(
            (s) => s.resolves && typeof s.quantity === 'number',
          );
          const expectedTotal = contributing.reduce(
            (sum, s) => sum + s.quantity! * s.price,
            0,
          );

          if (contributing.length === 0) {
            expect(data.walletTotal).toBeUndefined();
            expect(data.walletCurrency).toBeUndefined();
            expect(data.walletMixedCurrency).toBe(false);
          } else {
            expect(data.walletTotal).toBeCloseTo(expectedTotal, 6);
            expect(data.walletCurrency).toBe('USD');
            expect(data.walletMixedCurrency).toBe(false);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('mixed currencies over included holdings set walletMixedCurrency and leave walletCurrency undefined', async () => {
    // At least two quantified+resolved holdings, spanning >1 currency.
    const currencyArb = fc.constantFrom('USD', 'EUR', 'GBP');
    await fc.assert(
      fc.asyncProperty(
        fc.array(currencyArb, { minLength: 2, maxLength: 6 }),
        async (currencies) => {
          const holdings = currencies.map((_, i) => ({ symbol: `SYM${i}`, quantity: 2 }));
          const results = currencies.map((currency, i) => ({
            symbol: `SYM${i}`,
            regularMarketPrice: 50,
            currency,
          }));

          globalThis.fetch = vi.fn(async () =>
            quoteResponse(results),
          ) as unknown as typeof globalThis.fetch;

          const data = await financeProvider.fetch(
            { apiKey: 'k', holdings },
            ctxFor('en'),
          );

          const distinct = new Set(currencies);
          expect(data.walletTotal).toBeCloseTo(
            currencies.reduce((sum) => sum + 2 * 50, 0),
            6,
          );
          if (distinct.size > 1) {
            expect(data.walletMixedCurrency).toBe(true);
            expect(data.walletCurrency).toBeUndefined();
          } else {
            expect(data.walletMixedCurrency).toBe(false);
            expect(data.walletCurrency).toBe([...distinct][0]);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});

// ─── Property 5: Empty-collection guard ─────────────────────────────────────

describe('Feature: new-widgets, Property 5: Empty-collection guard', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('empty holdings always throws a typed "at least one … required" error before any network call', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0),
        languageArb,
        async (apiKey, language) => {
          const spy = vi.fn();
          globalThis.fetch = spy as unknown as typeof globalThis.fetch;

          let thrown: unknown;
          try {
            await financeProvider.fetch({ apiKey, holdings: [] }, ctxFor(language));
          } catch (err) {
            thrown = err;
          }
          expect(thrown).toBeInstanceOf(Error);
          expect((thrown as Error).message).toMatch(/at least one holding/);
          expect(spy).not.toHaveBeenCalled();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });
});
