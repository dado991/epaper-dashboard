/**
 * Core interfaces for the widget provider system. Each widget type registers
 * an implementation of `WidgetProvider` that knows how to fetch its data and
 * render an HTML fragment for inclusion in a dashboard.
 */

/**
 * Context passed to a provider's `fetch` method. Carries system-level state
 * (e.g. timezone, unit system) that multiple providers may need without
 * coupling them to the settings/DB layer directly.
 *
 * `db` and `widgetId` are the seam that lets the url-mode `static_image`
 * provider re-download its image during a fetch (Requirement 4.7): that
 * provider needs a Drizzle client and the id of the widget being fetched to run
 * the download/validate/store step, but `fetch(config, ctx)` carries neither in
 * its signature. The widgets fetch step (`fetchService.ts`) populates both
 * per-fetch; every other provider simply ignores them. They are optional so the
 * many call sites that build a context for pure/computed providers (previews,
 * tests) need not supply a DB handle.
 */
export interface ProviderContext {
  timezone: string;
  unitSystem: 'metric' | 'imperial';
  language: 'en' | 'it';
  locale: 'en' | 'it';
  /**
   * Drizzle client for providers that must touch the DB during a fetch (only
   * url-mode `static_image`, to persist its re-downloaded image). Typed loosely
   * (`unknown`) so `types.ts` stays dependency-light and introduces no import
   * cycle; the consuming provider narrows it to `DbClient`.
   */
  db?: unknown;
  /** The id of the widget currently being fetched (see {@link ProviderContext.db}). */
  widgetId?: number;
}

/**
 * An HTML string fragment. Providers produce this via their `render` method;
 * the dashboard template engine assembles fragments into a full-page HTML
 * document.
 */
export type HtmlFragment = string;

/**
 * How a widget's data is produced — the single authority consumed by the
 * renderer, the widgets service, the routes and the GUI (via
 * `classifyDataSource`).
 *
 * - `'static'`:   content comes only from config; never fetched. The provider's
 *                 `fetch` is pure (config-only) and may still run to shape the
 *                 config into render data.
 * - `'computed'`: data is derived locally with NO network, at render time. It
 *                 is never persisted and never scheduled (e.g. datetime,
 *                 countdown, world clocks).
 * - `'remote'`:   data comes from an external or LAN service; subject to the
 *                 per-widget minimum fetch interval and retry backoff.
 */
export type DataPolicy = 'static' | 'computed' | 'remote';

/**
 * The common interface every widget provider must implement (Requirement 3.8).
 * Adding a new widget type means adding one file implementing this interface
 * and registering it in the provider registry — no changes to dashboard,
 * scheduling, or rendering logic.
 */
export interface WidgetProvider<TConfig = unknown, TData = unknown> {
  /** Unique provider type key, matching `widgets.type` in the DB. */
  type: string;

  /**
   * How this provider's data is produced. Either a fixed {@link DataPolicy} or
   * — for config-dependent providers like `static_image` (`'static'` in upload
   * mode, `'remote'` in url mode) — a `resolveDataPolicy` method. Exactly one
   * form is set. This is the authoritative source for `classifyDataSource`.
   *
   * `resolveDataPolicy` is a METHOD (not a function-valued property) so its
   * config parameter is checked bivariantly, matching `fetch`/`render`; this
   * keeps every concrete `WidgetProvider<TConfig>` assignable to the registry's
   * `WidgetProvider<unknown>`.
   */
  dataPolicy?: DataPolicy;
  resolveDataPolicy?(config: TConfig): DataPolicy;

  /**
   * Fetches/computes the widget's current data given its config. `'static'` and
   * `'computed'` providers resolve without any external network call; only
   * `'remote'` providers reach out to a service.
   */
  fetch(config: TConfig, ctx: ProviderContext): Promise<TData>;

  /**
   * Renders the fetched data into an HTML fragment suitable for embedding
   * within a dashboard layout slot.
   */
  render(data: TData, config: TConfig): HtmlFragment;

  /**
   * Optional: whether this widget's backing API enforces a daily request quota
   * for the given config (drives the GUI's quota warning). Omitted means no
   * quota. A method (bivariant parameter) so a provider with multiple backends
   * can flag only the quota-limited ones (e.g. weather with OpenWeatherMap).
   */
  dailyQuota?(config: TConfig): boolean;
}
