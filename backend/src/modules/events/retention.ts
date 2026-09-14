/**
 * Retention setting for trace events — the fixed set of selectable retention
 * windows and their validation (Req 7.1, 7.2, 7.4). Defined in the events
 * module and imported by the settings module so the allowed set lives with the
 * event-domain config rather than in settings.
 */

/** Selectable retention windows in hours: 12h, 24h, 3d, 7d (Req 7.1, 7.2). */
export const RETENTION_HOURS_OPTIONS = [12, 24, 72, 168] as const;

/** Default retention window when unset (Req 7.4). */
export const DEFAULT_RETENTION_HOURS = 72;

export type RetentionHours = (typeof RETENTION_HOURS_OPTIONS)[number];

/** Type guard: accepts a retention value only if it is a member of the fixed set. */
export function isValidRetention(hours: number): hours is RetentionHours {
  return (RETENTION_HOURS_OPTIONS as readonly number[]).includes(hours);
}
