/**
 * Widget data-source classification — the single source of truth for the
 * static / computed / remote distinction used across the backend and GUI.
 *
 * The authoritative definition lives on each provider (its `dataPolicy` /
 * `resolveDataPolicy`); this module resolves it via the provider registry so
 * all other checks (forcing no fetch interval, gating fetches, hiding the
 * manual-refresh action, GUI badges) derive from one place and can never drift.
 */

import { resolveProviderDataPolicy } from './providers/index.js';
import type { DataPolicy } from './providers/types.js';

/**
 * A widget's data source classification.
 *
 * - `'static'`:   carries no refreshable data. Never fetched, never scheduled,
 *                 and cannot be manually refreshed. Content comes only from
 *                 config (e.g. `static_text`, upload-mode `static_image`).
 * - `'computed'`: data is derived locally with NO network, recomputed at render
 *                 time (e.g. `datetime`, `countdown`, `world_clocks`). Never
 *                 persisted; has no fetch interval and no manual refresh.
 * - `'remote'`:   data is fetched from an external or LAN service, subject to
 *                 the per-widget minimum fetch interval (e.g. google_calendar,
 *                 weather, immich, home_assistant, finance, url-mode
 *                 static_image).
 */
export type WidgetDataSource = DataPolicy;

/**
 * Classifies a widget as `'static'`, `'computed'` or `'remote'` from its type
 * and config, by resolving the registered provider's data policy.
 *
 * This is the authoritative classifier. An unknown type resolves to `'remote'`
 * (the registry's safe default), so a missing provider surfaces as a fetch
 * error rather than being silently treated as static.
 */
export function classifyDataSource(type: string, config: unknown): WidgetDataSource {
  return resolveProviderDataPolicy(type, config);
}
