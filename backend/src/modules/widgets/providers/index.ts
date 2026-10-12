import type { WidgetProvider, DataPolicy } from './types.js';
import { staticTextProvider } from './staticText.js';
import { staticImageProvider } from './staticImage.js';
import { datetimeProvider } from './datetime.js';
import { countdownProvider } from './countdown.js';
import { worldClocksProvider } from './worldClocks.js';
import { googleCalendarProvider } from './googleCalendar.js';
import { weatherProvider } from './weather.js';
import { financeProvider } from './finance.js';
import { immichProvider } from './immich.js';
import { homeAssistantProvider } from './homeAssistant.js';

export type { WidgetProvider, ProviderContext, HtmlFragment, DataPolicy } from './types.js';

/**
 * Central provider registry. To add a new widget type, implement
 * `WidgetProvider` in a new file and register it here — no changes to
 * dashboard, scheduling, or rendering logic required (Requirement 3.8).
 */
const registry = new Map<string, WidgetProvider>();

function register(provider: WidgetProvider): void {
  if (registry.has(provider.type)) {
    throw new Error(`Provider already registered for type: ${provider.type}`);
  }
  registry.set(provider.type, provider);
}

// Register built-in static providers
register(staticTextProvider);
register(staticImageProvider);
register(datetimeProvider);
register(countdownProvider);
register(worldClocksProvider);

// Register network-backed providers
register(googleCalendarProvider);
register(weatherProvider);
register(financeProvider);

// Register external data providers
register(immichProvider);
register(homeAssistantProvider);

/**
 * Returns the provider for a given widget type, or undefined if no
 * provider is registered for that type.
 */
export function getProvider(type: string): WidgetProvider | undefined {
  return registry.get(type);
}

/**
 * Returns all registered widget type keys.
 */
export function getRegisteredTypes(): string[] {
  return Array.from(registry.keys());
}

/**
 * Resolves a provider's effective {@link DataPolicy} for a given config.
 *
 * A provider sets exactly one of `dataPolicy` (fixed) or `resolveDataPolicy`
 * (config-dependent). An unknown type (no registered provider) is treated as
 * `'remote'` — the safe default: it is never silently skipped, and a failed
 * fetch is surfaced rather than hidden.
 */
export function resolveProviderDataPolicy(type: string, config: unknown): DataPolicy {
  const provider = registry.get(type);
  if (!provider) return 'remote';
  if (provider.resolveDataPolicy) return provider.resolveDataPolicy(config);
  return provider.dataPolicy ?? 'remote';
}

/**
 * Returns whether a provider's backing API enforces a daily request quota for
 * the given config (drives the GUI quota warning). False when the provider is
 * unknown or declares no quota.
 */
export function providerHasDailyQuota(type: string, config: unknown): boolean {
  const provider = registry.get(type);
  return provider?.dailyQuota?.(config) ?? false;
}
