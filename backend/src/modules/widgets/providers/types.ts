/**
 * Core interfaces for the widget provider system. Each widget type registers
 * an implementation of `WidgetProvider` that knows how to fetch its data and
 * render an HTML fragment for inclusion in a dashboard.
 */

/**
 * Context passed to a provider's `fetch` method. Carries system-level state
 * (e.g. timezone, unit system) that multiple providers may need without
 * coupling them to the settings/DB layer directly.
 */
export interface ProviderContext {
  timezone: string;
  unitSystem: 'metric' | 'imperial';
  language: 'en' | 'it';
  locale: 'en' | 'it';
}

/**
 * An HTML string fragment. Providers produce this via their `render` method;
 * the dashboard template engine assembles fragments into a full-page HTML
 * document.
 */
export type HtmlFragment = string;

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
   * Fetches/computes the widget's current data given its config. Static
   * providers (static_text, static_image, datetime, countdown) resolve
   * without any external network call (Requirement 3.2, 3.3).
   */
  fetch(config: TConfig, ctx: ProviderContext): Promise<TData>;

  /**
   * Renders the fetched data into an HTML fragment suitable for embedding
   * within a dashboard layout slot.
   */
  render(data: TData, config: TConfig): HtmlFragment;
}
