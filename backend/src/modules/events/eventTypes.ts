/**
 * Event type taxonomy — the single source of truth for the fixed set of
 * trace-event types (Req 6.1). Used by the recorder, the query API validation,
 * and exposed to the GUI for the filter dropdown.
 */
export const EVENT_TYPES = [
  'image-download',
  'widget-fetch-success',
  'widget-fetch-error',
  'dashboard-created',
  'dashboard-updated',
  'dashboard-deleted',
  'dashboard-render-success',
  'dashboard-render-error',
  'device-created',
  'device-updated',
  'device-deleted',
  'widget-created',
  'widget-updated',
  'widget-deleted',
  'device-token-refreshed',
  'settings-updated',
  'backup-created',
  'restore-started',
  'restore-completed',
  'restore-failed',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_TYPE_SET = new Set<string>(EVENT_TYPES);

export function isEventType(value: string): value is EventType {
  return EVENT_TYPE_SET.has(value);
}
