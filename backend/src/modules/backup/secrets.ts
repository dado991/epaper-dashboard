/**
 * Secret-field registry + secret-handling policy for Backup & Restore.
 *
 * A Backup_Archive is a logical JSON export of the installation. Several
 * entities carry live secrets that must not leave the box in clear text by
 * accident:
 *
 *   - `widgets.config` holds per-provider third-party credentials — the finance
 *     / weather / Immich API keys, the Home Assistant long-lived token, and the
 *     Google Calendar private `.ics` URL (itself an unauthenticated secret).
 *   - `settings.adminPasswordHash` is the admin credential hash.
 *   - the `app_config` session-signing secret lets anyone forge admin sessions.
 *
 * This module is the single source of truth for WHICH widget-config fields are
 * secret (keyed by widget `type`) and HOW a given {@link SecretMode} treats
 * them. The exporter, validator, and importer all consult it so the three modes
 * stay consistent and new providers are easy to cover.
 *
 * Policy (decided with the project owner):
 *   - `settings.adminPasswordHash` is NEVER backed up (nulled on export). A
 *     restore recreates admin credentials via first-run setup.
 *   - the session-signing secret `app_config` row is NEVER backed up and is
 *     regenerated on the next startup after a restore.
 *   - `devices.deviceTokenHash` is KEPT verbatim — it is only an opaque device
 *     identifier/credential hash, needed so restored devices keep working.
 *   - `widgets.config` secret fields are handled per {@link SecretMode}.
 */

import type { WidgetRow } from './format.js';

/**
 * How a backup treats the secret fields inside `widgets.config`.
 *
 *   - `strip`   — blank every known secret field and record which widget/field
 *                 pairs were cleared, so a restore can warn the operator to
 *                 re-enter them. The default: safe to store and share.
 *   - `encrypt` — keep the secrets, but the whole `data/` + `assets/` payload
 *                 is encrypted with a passphrase (see crypto.ts); the archive is
 *                 useless without it. For full disaster-recovery backups.
 *   - `include` — keep the secrets in clear text. Convenient but the archive is
 *                 a bundle of live credentials; the GUI warns on this choice.
 */
export type SecretMode = 'strip' | 'encrypt' | 'include';

/** The default secret mode when a caller does not specify one. */
export const DEFAULT_SECRET_MODE: SecretMode = 'strip';

/** Narrowing guard for an arbitrary string → {@link SecretMode}. */
export function isSecretMode(value: unknown): value is SecretMode {
  return value === 'strip' || value === 'encrypt' || value === 'include';
}

/**
 * Secret `widgets.config` keys, keyed by widget `type`. Mirrors the provider
 * config interfaces under `modules/widgets/providers/`:
 *
 *   - finance.ts         → `apiKey`
 *   - weather.ts         → `apiKey`
 *   - immich.ts          → `apiKey`
 *   - homeAssistant.ts   → `token`
 *   - googleCalendar.ts  → `icsUrl` (a private, unauthenticated URL = a secret)
 *
 * Keep this in sync when a provider gains or renames a credential field.
 */
export const WIDGET_SECRET_FIELDS: Record<string, readonly string[]> = {
  finance: ['apiKey'],
  weather: ['apiKey'],
  immich: ['apiKey'],
  home_assistant: ['token'],
  google_calendar: ['icsUrl'],
};

/** A single secret field that was cleared from a widget's config on export. */
export interface StrippedSecretField {
  /** The widget whose config field was blanked. */
  widgetId: number;
  /** The widget `type` (so the operator knows which provider to re-key). */
  widgetType: string;
  /** The config key that was cleared (e.g. `apiKey`, `token`, `icsUrl`). */
  field: string;
}

/**
 * Returns the secret config keys for a widget `type`, or an empty array when
 * the type has no known secrets. Unknown types (e.g. static text/image, date,
 * countdown) legitimately carry no credentials.
 */
export function secretFieldsFor(widgetType: string): readonly string[] {
  return WIDGET_SECRET_FIELDS[widgetType] ?? [];
}

/**
 * Produces a copy of `widgets` with every known secret field blanked (set to an
 * empty string) and reports which widget/field pairs were cleared. A field is
 * recorded as stripped only when it was actually present and non-empty, so the
 * re-enter-credentials warning never names a secret the widget never had.
 *
 * Pure: the input rows are not mutated; each affected row is shallow-copied with
 * a fresh re-serialized `config`. A widget whose `config` is not parseable JSON
 * is passed through untouched (it could not have carried a usable secret).
 */
export function stripWidgetSecrets(widgets: WidgetRow[]): {
  widgets: WidgetRow[];
  stripped: StrippedSecretField[];
} {
  const stripped: StrippedSecretField[] = [];
  const out = widgets.map((widget) => {
    const fields = secretFieldsFor(widget.type);
    if (fields.length === 0) return widget;

    let config: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(widget.config);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return widget;
      }
      config = parsed as Record<string, unknown>;
    } catch {
      return widget;
    }

    let changed = false;
    for (const field of fields) {
      const value = config[field];
      if (typeof value === 'string' && value.length > 0) {
        config[field] = '';
        changed = true;
        stripped.push({ widgetId: widget.id, widgetType: widget.type, field });
      }
    }

    if (!changed) return widget;
    return { ...widget, config: JSON.stringify(config) };
  });

  return { widgets: out, stripped };
}
