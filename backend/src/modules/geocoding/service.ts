/**
 * City → coordinates geocoding via OpenStreetMap Nominatim.
 *
 * Nominatim is free and keyless, but its usage policy requires a descriptive
 * User-Agent identifying the application and asks callers to keep request
 * volume low (≤ ~1 req/s). This lookup is user-initiated from the widget
 * config form (a person typing a city name), so volume is naturally low.
 *
 * This runs in the backend only — the render service has no internet access,
 * and the OWM/Nominatim endpoints must never be called from the browser
 * (CORS + rate-limit + attribution concerns). Results are returned to the GUI
 * so the user can pick one and fill the widget's lat/lon.
 */

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';

/**
 * Descriptive User-Agent sent to Nominatim, as required by their usage policy.
 * Mirrors the convention already used for the MET Norway weather sub-provider.
 */
const USER_AGENT = 'epaper-dashboard/1.0 (self-hosted weather dashboard)';

/** Maximum number of matches returned to the caller. */
const RESULT_LIMIT = 5;

/** Minimum query length before we bother hitting the network. */
const MIN_QUERY_LENGTH = 2;

/** Abort the upstream request after this many milliseconds. */
const REQUEST_TIMEOUT_MS = 8000;

/** A single geocoding match, normalized from the Nominatim response. */
export interface GeocodeResult {
  /** Human-readable label, e.g. "Raleigh, North Carolina, United States". */
  displayName: string;
  lat: number;
  lon: number;
}

/** Thrown when the query is missing or too short to geocode. */
export class InvalidQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidQueryError';
  }
}

/** Thrown when the upstream geocoding service fails or is unreachable. */
export class GeocodingUpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeocodingUpstreamError';
  }
}

interface NominatimEntry {
  display_name?: unknown;
  lat?: unknown;
  lon?: unknown;
}

/**
 * Looks up a free-text place name and returns up to {@link RESULT_LIMIT}
 * candidate coordinates. Throws {@link InvalidQueryError} for empty/short
 * queries and {@link GeocodingUpstreamError} when Nominatim is unreachable or
 * responds with an error.
 */
export async function geocodeCity(query: string): Promise<GeocodeResult[]> {
  const trimmed = query.trim();
  if (trimmed.length < MIN_QUERY_LENGTH) {
    throw new InvalidQueryError('query must be at least 2 characters');
  }

  const url =
    `${NOMINATIM_URL}?q=${encodeURIComponent(trimmed)}` +
    `&format=jsonv2&limit=${RESULT_LIMIT}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        // Nominatim returns English names when Accept-Language is set to 'en'.
        'Accept-Language': 'en',
      },
      signal: controller.signal,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'network error';
    throw new GeocodingUpstreamError(`geocoding request failed: ${reason}`);
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    throw new GeocodingUpstreamError(`geocoding service error: ${res.status}`);
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new GeocodingUpstreamError('geocoding service returned invalid JSON');
  }

  if (!Array.isArray(payload)) {
    return [];
  }

  return payload
    .map(normalizeEntry)
    .filter((r): r is GeocodeResult => r !== null)
    .slice(0, RESULT_LIMIT);
}

/**
 * Normalizes one raw Nominatim entry into a {@link GeocodeResult}, or `null`
 * when required fields are missing/unparseable. Nominatim returns lat/lon as
 * strings, so they are parsed and range-checked here.
 */
function normalizeEntry(raw: NominatimEntry): GeocodeResult | null {
  if (raw == null || typeof raw !== 'object') return null;
  const { display_name, lat, lon } = raw;
  if (typeof display_name !== 'string' || display_name.length === 0) return null;

  const parsedLat = typeof lat === 'string' ? Number.parseFloat(lat) : Number.NaN;
  const parsedLon = typeof lon === 'string' ? Number.parseFloat(lon) : Number.NaN;
  if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLon)) return null;
  if (parsedLat < -90 || parsedLat > 90 || parsedLon < -180 || parsedLon > 180) {
    return null;
  }

  return {
    displayName: display_name,
    lat: parsedLat,
    lon: parsedLon,
  };
}
