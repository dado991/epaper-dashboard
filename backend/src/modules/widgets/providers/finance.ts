/**
 * Finance widget provider (`finance`).
 *
 * Displays the last price for a configured list of instruments (stocks, ETFs,
 * bonds such as Italian BTPs) via the financeapi.net (YH Finance, base URL
 * `https://yfapi.net`) batch quote endpoint, plus an optional wallet total
 * computed from each holding's quantity times its last price. The provider
 * sends the configured API key in the `X-API-KEY` header and requests a single
 * batch quote for the unique symbol set; per holding it resolves
 * price/currency/change/name, marking symbols the API does not resolve as
 * unavailable rather than failing the whole widget.
 *
 * This file currently defines the config/data types; `fetch()` and `render()`
 * land in subsequent tasks and still throw until then.
 */

import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { strings } from './i18n.js';

/**
 * Minimal HTML-escape for text interpolated into the render fragment. Mirrors
 * the helper used by the home-assistant/world-clocks providers so all
 * user-derived text (holding names, currencies, labels) is neutralized before
 * it reaches the rendered document.
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Config shapes
// ---------------------------------------------------------------------------

/**
 * A single configured instrument: a symbol, an optional display label, and an
 * optional quantity. A configured quantity enables that holding's contribution
 * to the Wallet_Total.
 */
export interface HoldingConfig {
  /** The instrument symbol resolved by the finance API, e.g. `AAPL`, `VWCE.MI`. */
  symbol: string;
  /** Optional display label; overrides the resolved display name. */
  label?: string;
  /** Optional quantity held; enables this holding's wallet-total contribution. */
  quantity?: number;
}

/**
 * Widget configuration stored in `widgets.config` for a `finance` widget.
 * `apiKey` authenticates against the finance API; `holdings` is the ordered
 * list of instruments to display.
 */
export interface FinanceConfig {
  /** financeapi.net (YH Finance) API key, sent as the `X-API-KEY` header. */
  apiKey: string;
  /** Ordered list of holdings to display. */
  holdings: HoldingConfig[];
  /** Shared e-paper conversion mode (consumed by the preview pipeline). */
  conversionMode?: string;
  /** Shared e-paper threshold value (consumed by the preview pipeline). */
  thresholdValue?: number;
}

// ---------------------------------------------------------------------------
// Data shapes
// ---------------------------------------------------------------------------

/**
 * A single resolved holding quote, baked at fetch time so `render()` stays
 * pure. Price/currency/change fields are present only for a resolved symbol;
 * an unresolved symbol carries `available:false` and renders as unavailable
 * (Req 4.7, 5.6).
 */
export interface QuoteData {
  /** The configured symbol. */
  symbol: string;
  /** Resolved display name: label ?? shortName/longName ?? symbol. */
  name: string;
  /** False when the finance API did not resolve the symbol. */
  available: boolean;
  /** Last price, when resolved. */
  price?: number;
  /** ISO currency code of the price, when resolved. */
  currency?: string;
  /** Absolute day change, when available. */
  change?: number;
  /** Percent day change, when available. */
  changePercent?: number;
  /** Configured quantity, echoed through for the wallet computation. */
  quantity?: number;
  /** `quantity * price`, present only when both quantity and price are known. */
  value?: number;
}

/**
 * Self-contained data object returned by `fetch()` and persisted to
 * `widgets.lastDataJson`. Localized labels are baked in from `ctx.locale`.
 */
export interface FinanceData {
  /** Resolved quotes, one per configured holding, in config order. */
  quotes: QuoteData[];
  /** Sum of `quantity * price` over available+quantified holdings; present only when any holding has a quantity + price. */
  walletTotal?: number;
  /** The single currency of the wallet total, when all included holdings share one. */
  walletCurrency?: string;
  /** True when included holdings span more than one currency. */
  walletMixedCurrency: boolean;
  /** ISO 8601 timestamp of when the data was fetched. */
  generatedAt: string;
  /** Localized labels baked at fetch time. */
  labels: { unavailable: string; wallet: string; mixedCurrency: string };
}

// ---------------------------------------------------------------------------
// Finance API response types (relevant subset)
// ---------------------------------------------------------------------------

/**
 * Base URL of the financeapi.net (YH Finance) API. All requests send the
 * configured API key in the `X-API-KEY` header.
 */
const FINANCE_API_BASE = 'https://yfapi.net';

/** How long the single batch-quote request may run before it is aborted. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * A single entry in the batch-quote response's `quoteResponse.result[]` array.
 * Only the fields the provider consumes are typed; the API returns many more.
 */
interface FinanceQuoteResult {
  symbol?: string;
  regularMarketPrice?: number;
  currency?: string;
  regularMarketChange?: number;
  regularMarketChangePercent?: number;
  shortName?: string;
  longName?: string;
  [key: string]: unknown;
}

/** Subset of the batch-quote response: `{ quoteResponse: { result: [...] } }`. */
interface FinanceQuoteResponse {
  quoteResponse?: {
    result?: FinanceQuoteResult[];
  };
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Provider registration for `finance`. `fetch()` issues a single batch quote
 * for the unique symbol set and bakes a self-contained, localized data object;
 * `render()` lands in a subsequent task and still throws until then. The
 * provider is intentionally not registered in `providers/index.ts` yet.
 */
export const financeProvider: WidgetProvider<FinanceConfig, FinanceData> = {
  type: 'finance',
  dataPolicy: 'remote',
  // The Yahoo Finance (yfapi.net) backend enforces a daily request quota.
  dailyQuota(): boolean {
    return true;
  },

  /**
   * Fetches a single batch quote for the unique configured symbols and resolves
   * per-holding price/currency/change/name, then computes the optional wallet
   * total.
   *
   * 1. Throws (before any network call) when the API key is missing (Req 4.5)
   *    or the holdings list is empty (Req 5.7).
   * 2. `GET /v6/finance/quote?symbols=...` with the `X-API-KEY` header for the
   *    unique symbol set (Req 4.2, 4.3); a non-2xx status or a network/transport
   *    error throws, naming the request (Req 4.6).
   * 3. Indexes the results by symbol; per holding resolves
   *    price/currency/change/name (name = label ?? shortName/longName ?? symbol,
   *    Req 4.4). A symbol the API does not resolve is marked `available:false`
   *    (Req 4.7); `value = quantity * price` when both are known (Req 5.3).
   * 4. Computes `walletTotal` / `walletCurrency` / `walletMixedCurrency` over
   *    the available+quantified holdings (Req 5.3, 5.4, 5.6).
   * 5. Bakes the localized labels from `ctx.language`.
   */
  async fetch(config: FinanceConfig, ctx: ProviderContext): Promise<FinanceData> {
    const apiKey = config.apiKey?.trim();
    if (!apiKey) {
      throw new Error('Finance provider: financeapi.net API key required');
    }

    const holdings = config.holdings ?? [];
    if (holdings.length === 0) {
      throw new Error('Finance provider: at least one holding required');
    }

    // Unique symbol set (dedupe) for a single batch request (Req 4.3).
    const uniqueSymbols = [...new Set(holdings.map((h) => h.symbol))];
    const symbolsParam = uniqueSymbols.map((s) => encodeURIComponent(s)).join(',');
    const url = `${FINANCE_API_BASE}/v6/finance/quote?symbols=${symbolsParam}`;

    let res: Response;
    try {
      res = await fetch(url, {
        headers: { 'X-API-KEY': apiKey },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Finance provider: batch quote request failed: ${reason}`, { cause: err });
    }

    if (!res.ok) {
      throw new Error(
        `Finance provider: batch quote request failed: ${res.status} ${res.statusText}`,
      );
    }

    const body = (await res.json()) as FinanceQuoteResponse;
    const results = body.quoteResponse?.result ?? [];

    // Index resolved results by symbol for per-holding lookup.
    const bySymbol = new Map<string, FinanceQuoteResult>();
    for (const result of results) {
      if (typeof result.symbol === 'string') {
        bySymbol.set(result.symbol, result);
      }
    }

    const quotes: QuoteData[] = holdings.map((holding) =>
      resolveHolding(holding, bySymbol.get(holding.symbol)),
    );

    // Wallet: sum over available+quantified holdings — only those with both a
    // configured quantity and a resolved price contribute (Req 5.3, 5.6).
    const contributing = quotes.filter(
      (q) => q.available && typeof q.quantity === 'number' && typeof q.price === 'number',
    );

    let walletTotal: number | undefined;
    let walletCurrency: string | undefined;
    let walletMixedCurrency = false;
    if (contributing.length > 0) {
      walletTotal = contributing.reduce((sum, q) => sum + q.quantity! * q.price!, 0);
      const currencies = new Set(
        contributing
          .map((q) => q.currency)
          .filter((c): c is string => typeof c === 'string'),
      );
      if (currencies.size > 1) {
        walletMixedCurrency = true;
      } else if (currencies.size === 1) {
        walletCurrency = [...currencies][0];
      }
    }

    const s = strings(ctx.language);

    const data: FinanceData = {
      quotes,
      walletMixedCurrency,
      generatedAt: new Date().toISOString(),
      labels: {
        unavailable: s.financeUnavailable,
        wallet: s.financeWallet,
        mixedCurrency: s.financeMixedCurrency,
      },
    };
    if (walletTotal !== undefined) {
      data.walletTotal = walletTotal;
    }
    if (walletCurrency !== undefined) {
      data.walletCurrency = walletCurrency;
    }
    return data;
  },

  /**
   * Renders the resolved holdings as a vertical list of rows, each
   * `name · price+currency · change`, plus an optional wallet footer. Pure over
   * `FinanceData`: no network, randomness, or wall-clock reads — every value
   * comes from the data object baked by `fetch()`.
   *
   * - The day change carries an up/down glyph (▲/▼) and an explicit +/- sign so
   *   the direction survives the monochrome e-paper conversion without relying
   *   on color (Req 5.2).
   * - Unavailable holdings show the localized `unavailable` label in place of a
   *   price/change (Req 5.6).
   * - When `walletTotal` is present, a footer shows the wallet label + total
   *   (with the currency when unmixed); when `walletMixedCurrency` is set, it
   *   shows the mixed-currency notice instead of a single currency (Req 5.3,
   *   5.4).
   * - All text is HTML-escaped. Number formatting is deterministic over the
   *   data so `render()` stays pure.
   */
  render(data: FinanceData, _config: FinanceConfig): HtmlFragment {
    // Defensive fallbacks for stale cached data that predates the labels field.
    const labels = data.labels ?? {
      unavailable: strings('en').financeUnavailable,
      wallet: strings('en').financeWallet,
      mixedCurrency: strings('en').financeMixedCurrency,
    };

    const quotes = data.quotes ?? [];
    const rows = quotes.map((quote) => renderRow(quote, labels.unavailable)).join('');

    const footer = renderWalletFooter(data, labels);

    return (
      `<div style="display:flex;flex-direction:column;height:100%;padding:8px;` +
      `font-family:sans-serif;gap:6px;box-sizing:border-box;overflow:hidden">` +
      rows +
      footer +
      `</div>`
    );
  },
};

// ---------------------------------------------------------------------------
// Render helpers (pure; consume only the baked data)
// ---------------------------------------------------------------------------

/** Localized labels baked into the data. */
type FinanceLabels = FinanceData['labels'];

/**
 * Formats a numeric amount to two decimal places with grouped thousands, using
 * a fixed representation so `render()` stays deterministic over the data (no
 * locale/Intl dependence at render time). Non-finite values render as `—`.
 */
function formatAmount(value: number): string {
  if (!Number.isFinite(value)) {
    return '\u2014';
  }
  const fixed = value.toFixed(2);
  const [intPart, fracPart] = fixed.split('.');
  const sign = intPart!.startsWith('-') ? '-' : '';
  const digits = sign ? intPart!.slice(1) : intPart!;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}${grouped}.${fracPart}`;
}

/**
 * Renders the day-change cell for a resolved holding: an up/down glyph plus an
 * explicit +/- sign and the change value (absolute + percent when present), so
 * the direction reads without color (Req 5.2). Returns '' when no change data
 * is available.
 */
function renderChange(quote: QuoteData): string {
  if (typeof quote.change !== 'number' && typeof quote.changePercent !== 'number') {
    return '';
  }

  // Direction is driven by the absolute change when present, else the percent.
  const basis = typeof quote.change === 'number' ? quote.change : quote.changePercent!;
  const up = basis >= 0;
  const glyph = up ? '\u25B2' : '\u25BC'; // ▲ / ▼
  const sign = up ? '+' : '-';

  const parts: string[] = [];
  if (typeof quote.change === 'number') {
    parts.push(formatAmount(Math.abs(quote.change)));
  }
  if (typeof quote.changePercent === 'number') {
    parts.push(`(${formatAmount(Math.abs(quote.changePercent))}%)`);
  }
  const text = escapeHtml(`${sign}${parts.join(' ')}`);

  return (
    `<span style="flex:none;font-size:13px;text-align:right;white-space:nowrap">` +
    `<span aria-hidden="true" style="font-size:11px">${glyph}</span> ${text}</span>`
  );
}

/**
 * Renders the price+currency cell for a resolved holding. Returns '' when the
 * price is unknown.
 */
function renderPrice(quote: QuoteData): string {
  if (typeof quote.price !== 'number') {
    return '';
  }
  const price = escapeHtml(formatAmount(quote.price));
  const currency = quote.currency ? ` ${escapeHtml(quote.currency)}` : '';
  return (
    `<span style="flex:none;font-size:14px;font-weight:bold;text-align:right;white-space:nowrap">` +
    `${price}${currency}</span>`
  );
}

/**
 * Renders a single holding row: the name on the left (growing to fill the row),
 * then the price+currency and the direction-marked day change on the right. An
 * unavailable holding shows the localized unavailable label in place of the
 * price/change cells (Req 5.6). All text is HTML-escaped.
 */
function renderRow(quote: QuoteData, unavailableLabel: string): string {
  const nameHtml =
    `<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;` +
    `white-space:nowrap;font-size:14px">${escapeHtml(quote.name)}</span>`;

  let right: string;
  if (!quote.available) {
    right =
      `<span style="flex:none;font-size:13px;text-align:right">` +
      `${escapeHtml(unavailableLabel)}</span>`;
  } else {
    right = renderPrice(quote) + renderChange(quote);
  }

  return (
    `<div style="display:flex;align-items:center;gap:8px">` + nameHtml + right + `</div>`
  );
}

/**
 * Renders the optional wallet footer. Shown only when `walletTotal` is present
 * (Req 5.3, 5.5). Displays the wallet label + total; appends the currency when
 * the holdings share one, or the localized mixed-currency notice when they span
 * more than one (Req 5.4). All text is HTML-escaped.
 */
function renderWalletFooter(data: FinanceData, labels: FinanceLabels): string {
  if (typeof data.walletTotal !== 'number') {
    return '';
  }

  const total = escapeHtml(formatAmount(data.walletTotal));
  let suffix: string;
  if (data.walletMixedCurrency) {
    suffix = ` <span style="font-size:11px;font-weight:normal">(${escapeHtml(labels.mixedCurrency)})</span>`;
  } else if (data.walletCurrency) {
    suffix = ` ${escapeHtml(data.walletCurrency)}`;
  } else {
    suffix = '';
  }

  return (
    `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;` +
    `margin-top:auto;border-top:1px solid #000;padding-top:4px">` +
    `<span style="font-size:13px;font-weight:bold">${escapeHtml(labels.wallet)}</span>` +
    `<span style="font-size:14px;font-weight:bold;text-align:right;white-space:nowrap">` +
    `${total}${suffix}</span>` +
    `</div>`
  );
}

/**
 * Resolves a single holding against its batch-quote result (if any):
 * - An absent result (symbol the API did not resolve) → `available:false`
 *   (Req 4.7); the name still resolves to the configured label or the symbol.
 * - A present result → price/currency/change/changePercent and a display name
 *   (label ?? shortName/longName ?? symbol, Req 4.4); `value = quantity * price`
 *   when both are known (Req 5.3).
 */
function resolveHolding(
  holding: HoldingConfig,
  result: FinanceQuoteResult | undefined,
): QuoteData {
  if (!result) {
    const quote: QuoteData = {
      symbol: holding.symbol,
      name: holding.label ?? holding.symbol,
      available: false,
    };
    if (typeof holding.quantity === 'number') {
      quote.quantity = holding.quantity;
    }
    return quote;
  }

  const name = holding.label ?? result.shortName ?? result.longName ?? holding.symbol;

  const quote: QuoteData = {
    symbol: holding.symbol,
    name,
    available: true,
  };
  if (typeof result.regularMarketPrice === 'number') {
    quote.price = result.regularMarketPrice;
  }
  if (typeof result.currency === 'string') {
    quote.currency = result.currency;
  }
  if (typeof result.regularMarketChange === 'number') {
    quote.change = result.regularMarketChange;
  }
  if (typeof result.regularMarketChangePercent === 'number') {
    quote.changePercent = result.regularMarketChangePercent;
  }
  if (typeof holding.quantity === 'number') {
    quote.quantity = holding.quantity;
  }
  if (typeof holding.quantity === 'number' && typeof quote.price === 'number') {
    quote.value = holding.quantity * quote.price;
  }
  return quote;
}
