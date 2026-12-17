/**
 * Home Assistant widget provider (`home_assistant`).
 *
 * Displays the current state of a configured set of Home Assistant entities,
 * fetched over the LAN from a Home Assistant instance using a long-lived
 * access token. All requests send `Authorization: Bearer <token>` to the
 * configured base URL; per-entity `GET /api/states/{entity_id}` is used so a
 * single unknown entity yields a 404 for just that entity without pulling the
 * whole state set.
 *
 * This file currently defines the config/data types and the connection
 * resolver; `fetch()` and `render()` land in subsequent tasks.
 */

import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { strings } from './i18n.js';

/**
 * Minimal HTML-escape for text interpolated into the render fragment. Mirrors
 * the helper used by the weather/immich providers so all user-derived text
 * (entity names, states, units, icon names) is neutralized before it reaches
 * the rendered document.
 */
function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Config & Data shapes
// ---------------------------------------------------------------------------

/**
 * A single Home Assistant entity to display: its `entity_id`, plus an optional
 * display label and an optional Material Symbols icon override.
 */
export interface HAEntityConfig {
  /** The Home Assistant entity id, e.g. `sensor.living_room_temperature`. */
  entityId: string;
  /** Optional display label; overrides the entity's `friendly_name`. */
  label?: string;
  /** Optional Material Symbols icon name override. */
  icon?: string;
}

/**
 * Widget configuration stored in `widgets.config` for a `home_assistant`
 * widget. `baseUrl` + `token` form the HA_Connection; `entities` is the ordered
 * list of entities to display.
 */
export interface HomeAssistantConfig {
  /** Base URL of the Home Assistant instance, e.g. `http://192.168.1.10:8123`. */
  baseUrl: string;
  /** Long-lived access token sent as a `Bearer` token. */
  token: string;
  /** Ordered list of entities to display. */
  entities: HAEntityConfig[];
}

/**
 * A single resolved entity state, baked at fetch time so `render()` stays pure.
 */
export interface HAEntityState {
  /** The configured entity id. */
  entityId: string;
  /** Resolved display name: label ?? friendly_name ?? entityId. */
  name: string;
  /** Raw state string, or a sentinel for an unavailable entity. */
  state: string;
  /** The entity's `unit_of_measurement` attribute, when present. */
  unit?: string;
  /** False when Home Assistant returned no state for the entity. */
  available: boolean;
  /**
   * Set when the state is boolean-like (on/off, open/closed, home/away,
   * true/false, locked/unlocked); true for the "active" side.
   */
  booleanState?: boolean;
  /** Resolved Material Symbols icon name. */
  icon: string;
}

/**
 * Self-contained data object returned by `fetch()` and persisted to
 * `widgets.lastDataJson`. Localized labels are baked in from `ctx.language`.
 */
export interface HomeAssistantData {
  /** Resolved states, one per configured entity, in config order. */
  entities: HAEntityState[];
  /** ISO 8601 timestamp of when the data was fetched. */
  generatedAt: string;
  /** Localized labels baked at fetch time from `ctx.language`. */
  labels: { unavailable: string };
}

// ---------------------------------------------------------------------------
// Connection resolution
// ---------------------------------------------------------------------------

/** Resolved Home Assistant connection: a non-empty base URL and token. */
export interface HomeAssistantConnection {
  baseUrl: string;
  token: string;
}

/**
 * Resolves the Home Assistant connection from config. Throws a typed error
 * naming the missing field — before any network call — when the base URL or
 * token is absent (Req 1.5).
 */
export function resolveConnection(config: HomeAssistantConfig): HomeAssistantConnection {
  if (!config.baseUrl) {
    throw new Error('Home Assistant provider: baseUrl is required');
  }
  if (!config.token) {
    throw new Error('Home Assistant provider: token is required');
  }
  return { baseUrl: config.baseUrl, token: config.token };
}

// ---------------------------------------------------------------------------
// Home Assistant API response types (relevant subset)
// ---------------------------------------------------------------------------

/**
 * Subset of the object returned by `GET /api/states/{entity_id}`. Home Assistant
 * returns `{ entity_id, state, attributes, ... }`; only `state` and a couple of
 * attributes are consumed here.
 */
interface HAStateResponse {
  entity_id: string;
  state: string;
  attributes?: {
    friendly_name?: string;
    unit_of_measurement?: string;
    /** Home Assistant's own icon hint (e.g. `mdi:*`); not used for resolution. */
    icon?: string;
    [key: string]: unknown;
  };
}

/** How long a single per-entity request may run before it is aborted. */
const REQUEST_TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// Boolean-state resolution
// ---------------------------------------------------------------------------

/**
 * Maps boolean-like Home Assistant state strings to the "active" side. Each
 * pair is `[activeValue, inactiveValue]`; a state matching the active value
 * resolves `booleanState:true`, the inactive value `false`, and anything else
 * leaves `booleanState` undefined so the entity renders as a plain value.
 *
 * Covers the common domains: switches/lights (`on`/`off`), covers
 * (`open`/`closed`), presence (`home`/`away`), locks (`locked`/`unlocked`), and
 * raw booleans (`true`/`false`).
 */
const BOOLEAN_STATE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['on', 'off'],
  ['open', 'closed'],
  ['home', 'away'],
  ['locked', 'unlocked'],
  ['true', 'false'],
];

/**
 * Resolves the boolean-ness of a raw state string. Returns `true`/`false` for a
 * recognized boolean-like state (case-insensitive) and `undefined` for any
 * other value (e.g. a numeric sensor reading), so non-boolean entities render
 * their value+unit unchanged (Req 2.3, 2.4).
 */
export function resolveBooleanState(state: string): boolean | undefined {
  const normalized = state.trim().toLowerCase();
  for (const [active, inactive] of BOOLEAN_STATE_PAIRS) {
    if (normalized === active) {
      return true;
    }
    if (normalized === inactive) {
      return false;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Icon resolution
// ---------------------------------------------------------------------------

/**
 * Default Material Symbols icon per entity domain (the part of an `entity_id`
 * before the first dot). Used when the config carries no icon override.
 */
const DOMAIN_DEFAULT_ICONS: Record<string, string> = {
  light: 'lightbulb',
  switch: 'toggle_on',
  sensor: 'sensors',
  binary_sensor: 'sensors',
  climate: 'thermostat',
  lock: 'lock',
  cover: 'blinds',
  person: 'person',
  device_tracker: 'my_location',
  fan: 'mode_fan',
  media_player: 'speaker',
  camera: 'photo_camera',
  vacuum: 'cleaning_services',
  weather: 'wb_sunny',
  sun: 'wb_sunny',
  automation: 'bolt',
  scene: 'movie',
  script: 'terminal',
};

/** Generic fallback icon when no override or domain default applies. */
const GENERIC_ICON = 'sensors';

/**
 * Resolves the Material Symbols icon for an entity: an explicit config override
 * wins, otherwise a per-domain default, otherwise a generic icon
 * (Req 2.1, 2.4).
 */
export function resolveIcon(entityId: string, override?: string): string {
  const trimmed = override?.trim();
  if (trimmed) {
    return trimmed;
  }
  const domain = entityId.split('.')[0] ?? '';
  return DOMAIN_DEFAULT_ICONS[domain] ?? GENERIC_ICON;
}

// ---------------------------------------------------------------------------
// Per-entity fetch
// ---------------------------------------------------------------------------

/**
 * Fetches and resolves a single entity's state via
 * `GET {baseUrl}/api/states/{entityId}` with a bearer token.
 *
 * - 404 (unknown/missing entity) resolves to `available:false` so one unknown
 *   entity does not fail the whole widget (Req 2.6).
 * - Any other non-2xx status or a network/transport error throws, naming the
 *   failing request (Req 2.7).
 * - On success, resolves `name` (label ?? friendly_name ?? entityId), `unit`,
 *   `booleanState`, and `icon` (Req 2.3, 2.4).
 */
async function fetchEntityState(
  baseUrl: string,
  token: string,
  entity: HAEntityConfig,
): Promise<HAEntityState> {
  const base = baseUrl.replace(/\/+$/, '');
  const url = `${base}/api/states/${encodeURIComponent(entity.entityId)}`;
  const icon = resolveIcon(entity.entityId, entity.icon);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    // Network / transport error — identify the failing request (Req 2.7).
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Home Assistant provider: request failed for entity "${entity.entityId}": ${reason}`,
      { cause: err },
    );
  }

  // Unknown/missing entity → unavailable, not a widget failure (Req 2.6).
  if (res.status === 404) {
    return {
      entityId: entity.entityId,
      name: entity.label ?? entity.entityId,
      state: '',
      available: false,
      icon,
    };
  }

  // Any other non-2xx status is a transport-level failure (Req 2.7).
  if (!res.ok) {
    throw new Error(
      `Home Assistant provider: request failed for entity "${entity.entityId}": ${res.status} ${res.statusText}`,
    );
  }

  const body = (await res.json()) as HAStateResponse;
  const attributes = body.attributes ?? {};
  const name = entity.label ?? attributes.friendly_name ?? entity.entityId;
  const rawState = typeof body.state === 'string' ? body.state : String(body.state ?? '');
  const booleanState = resolveBooleanState(rawState);

  // Home Assistant reports a device that is offline as the literal state
  // "unavailable". Treat it like a missing entity so both show the same
  // localized label instead of the raw lowercase word.
  if (rawState.toLowerCase() === 'unavailable') {
    return { entityId: entity.entityId, name, state: '', available: false, icon };
  }

  const resolved: HAEntityState = {
    entityId: entity.entityId,
    name,
    state: rawState,
    available: true,
    icon,
  };
  if (attributes.unit_of_measurement) {
    resolved.unit = attributes.unit_of_measurement;
  }
  if (booleanState !== undefined) {
    resolved.booleanState = booleanState;
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export const homeAssistantProvider: WidgetProvider<HomeAssistantConfig, HomeAssistantData> = {
  type: 'home_assistant',
  dataPolicy: 'remote',

  /**
   * Resolves the connection, then fetches each configured entity's state over
   * the LAN and bakes a self-contained, localized data object for `render()`.
   *
   * 1. `resolveConnection` throws (before any network call) when the base URL
   *    or token is missing (Req 1.5).
   * 2. Throws when `entities` is empty (Req 2.5).
   * 3. Per entity, `GET /api/states/{entityId}` with a bearer token; a 404 /
   *    missing entity resolves to `available:false` (Req 2.6), any other
   *    non-2xx / network error throws (Req 2.7).
   * 4. Resolves `name`, `unit`, `booleanState`, and `icon` per entity
   *    (Req 2.3, 2.4).
   * 5. Bakes the localized `unavailable` label from `ctx.language`.
   */
  async fetch(config: HomeAssistantConfig, ctx: ProviderContext): Promise<HomeAssistantData> {
    const { baseUrl, token } = resolveConnection(config);

    const entities = config.entities ?? [];
    if (entities.length === 0) {
      throw new Error('Home Assistant provider: at least one entity is required');
    }

    // Bounded by the number of configured entities; run sequentially so a
    // transport failure surfaces deterministically.
    const resolved: HAEntityState[] = [];
    for (const entity of entities) {
      resolved.push(await fetchEntityState(baseUrl, token, entity));
    }

    const s = strings(ctx.language);
    return {
      entities: resolved,
      generatedAt: new Date().toISOString(),
      labels: { unavailable: s.homeAssistantUnavailable },
    };
  },

  /**
   * Renders the resolved entity states as a vertical list of rows, each
   * `icon · name · value+unit` (Req 2.3). Pure over `HomeAssistantData`: no
   * network, randomness, or wall-clock reads — every value comes from the data
   * object baked by `fetch()`.
   *
   * - Boolean-like entities render a filled vs. outline Material Symbols icon so
   *   the on/off distinction survives the monochrome e-paper conversion without
   *   relying on color (Req 2.4). The fill is driven by the `FILL` axis of the
   *   variable Material Symbols font.
   * - Unavailable entities show the localized `unavailable` label in place of a
   *   value (Req 2.6).
   * - All text is HTML-escaped.
   */
  render(data: HomeAssistantData, _config: HomeAssistantConfig): HtmlFragment {
    // Defensive fallback for stale cached data that predates the labels field.
    const unavailableLabel = data.labels?.unavailable ?? strings('en').homeAssistantUnavailable;

    const entities = data.entities ?? [];

    const rows = entities.map((entity) => renderRow(entity, unavailableLabel)).join('');

    return (
      `<div style="display:flex;flex-direction:column;height:100%;padding:8px;` +
      `font-family:sans-serif;gap:6px;overflow:hidden">` +
      rows +
      `</div>`
    );
  },
};

/**
 * Renders a single entity row: an icon on the left, the name in the middle
 * (growing to fill the row), and the value+unit (or the unavailable label) on
 * the right. Boolean entities get a filled/outline icon for on/off contrast.
 */
function renderRow(entity: HAEntityState, unavailableLabel: string): string {
  const isBoolean = entity.booleanState !== undefined;
  const active = entity.booleanState === true;

  // Boolean-like entities render a filled icon when active, an outline icon when
  // inactive — a high-contrast distinction that survives monochrome conversion
  // (Req 2.4). Non-boolean entities use the plain outline icon. The fill is set
  // via the variable Material Symbols `FILL` axis.
  const iconStyle = isBoolean
    ? `font-size:22px;flex:none;font-variation-settings:'FILL' ${active ? 1 : 0}`
    : `font-size:22px;flex:none`;
  const iconHtml = `<span class="material-symbols" style="${iconStyle}">${escapeHtml(entity.icon)}</span>`;

  const nameHtml =
    `<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;` +
    `white-space:nowrap;font-size:14px">${escapeHtml(entity.name)}</span>`;

  const valueHtml =
    `<span style="flex:none;font-size:14px;font-weight:bold;text-align:right">` +
    `${renderValue(entity, unavailableLabel)}</span>`;

  return (
    `<div style="display:flex;align-items:center;gap:8px">` +
    iconHtml +
    nameHtml +
    valueHtml +
    `</div>`
  );
}

/**
 * Renders the right-hand value cell for an entity:
 * - unavailable → the localized unavailable label (Req 2.6),
 * - boolean-like → the raw state text (kept alongside the filled/outline icon),
 * - otherwise → the state value followed by its `unit_of_measurement` when
 *   present (Req 2.3).
 * All text is HTML-escaped.
 */
function renderValue(entity: HAEntityState, unavailableLabel: string): string {
  if (!entity.available) {
    return escapeHtml(unavailableLabel);
  }
  const value = escapeHtml(entity.state);
  return entity.unit ? `${value} ${escapeHtml(entity.unit)}` : value;
}
