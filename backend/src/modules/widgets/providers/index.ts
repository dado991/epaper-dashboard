import type { WidgetProvider } from './types.js';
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

export type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

/**
 * Central provider registry. To add a new widget type, implement
 * `WidgetProvider` in a new file and register it here — no changes to
 * dashboard, scheduling, or rendering logic required (Requirement 3.8).
 */
const registry = new Map<string, WidgetProvider<any, any>>();

function register(provider: WidgetProvider<any, any>): void {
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
export function getProvider(type: string): WidgetProvider<any, any> | undefined {
  return registry.get(type);
}

/**
 * Returns all registered widget type keys.
 */
export function getRegisteredTypes(): string[] {
  return Array.from(registry.keys());
}
