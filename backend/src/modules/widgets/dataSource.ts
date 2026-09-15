/**
 * Widget data-source classification — the single source of truth for the
 * "static vs live" distinction used across the backend and GUI.
 *
 * Kept dependency-free (no DB, no provider, no render imports) so it can be
 * imported anywhere — the widgets service, the dashboard renderer, and routes —
 * without creating import cycles.
 */

/**
 * A widget's data source classification.
 *
 * - `'static'`: carries no refreshable data. It never goes through a provider
 *   fetch, is never scheduled, and cannot be manually refreshed. Today this is
 *   `static_text` and `static_image` in upload mode.
 * - `'live'`: has data that is (re)computed or fetched on a schedule. This
 *   includes network-backed widgets (google_calendar, weather, immich,
 *   url-mode static_image) as well as no-network-but-recomputed widgets
 *   (datetime, countdown).
 */
export type WidgetDataSource = 'static' | 'live';

/**
 * Classifies a widget as `'static'` or `'live'` from its type and config.
 *
 * This is the authoritative definition of static-ness. All other checks
 * (forcing a zero refresh interval, gating scheduler fetches, hiding the
 * manual-refresh action) derive from this single function so they can never
 * drift apart.
 */
export function classifyDataSource(type: string, config: unknown): WidgetDataSource {
  if (type === 'static_text') return 'static';
  if (type === 'static_image') {
    const cfg = (config ?? {}) as Record<string, unknown>;
    return cfg.imageSourceMode === 'upload' ? 'static' : 'live';
  }
  return 'live';
}
