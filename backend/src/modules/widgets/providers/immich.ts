import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import dayjs from './dayjsSetup.js';
import { typographyToCss, type TypographyConfig } from './typography.js';
import { strings, type Language } from './i18n.js';

// ---------------------------------------------------------------------------
// Config & Data shapes
// ---------------------------------------------------------------------------

export type ImmichSource = 'memories' | 'favorites' | 'album';
/**
 * How the `memories` source picks which day's "on this day" memories to show:
 * - `thisDay`: today's month/day across past years (the classic behavior).
 * - `randomDay`: a single randomly chosen past calendar day.
 */
export type MemoriesMode = 'thisDay' | 'randomDay';
/**
 * What the `memories` source does when the selected day has no memories:
 * - `none` (default): render a localized "no memories" placeholder instead of
 *   any photo (and never throw for the empty-day case).
 * - `randomDay`: retry memories for a random past calendar day.
 * - `favorites`: pull a random favorited photo (same as the `favorites` source).
 * - `album`: pull a random photo from `memoriesFallbackAlbumId` (same as the
 *   `album` source).
 */
export type MemoriesFallback = 'none' | 'randomDay' | 'favorites' | 'album';
export type GridLayout = 'single' | 'two_vertical' | 'two_horizontal' | 'grid_2x2';
export type FitMode = 'cover' | 'contain' | 'fill';

/** Photo selection ordering over the candidate pool before slot selection. */
export type SelectionOrder = 'random' | 'newest' | 'oldest';

/**
 * Which parts of the Capture_Overlay to render. Each toggle is optional; the
 * resolved defaults are date+location on (see `ImmichData`).
 */
export interface OverlayContentToggles {
  /** Include the capture date. Default true. */
  date?: boolean;
  /** Include the location. Default true. */
  location?: boolean;
}

export interface ImmichConfig {
  /** Base URL of the Immich instance, e.g. 'http://192.168.1.50:2283'. */
  serverUrl: string;
  /** Legacy key still honored for backward compatibility. */
  immichUrl?: string;
  /** API key for the x-api-key header. */
  apiKey: string;

  source: ImmichSource;
  /**
   * Which day the `memories` source is scoped to. Default `thisDay`. Only
   * meaningful when `source === 'memories'`.
   */
  memoriesMode?: MemoriesMode;
  /**
   * What to do when the `memories` source finds no memories for the selected
   * day. Default `none` (render a localized placeholder). Only meaningful when
   * `source === 'memories'`.
   */
  memoriesFallback?: MemoriesFallback;
  /**
   * Album to draw from when `memoriesFallback === 'album'`. Kept separate from
   * the primary `albumId` (which is the album *source* selection) so a memories
   * widget can point its fallback at a different album.
   */
  memoriesFallbackAlbumId?: string;
  /** Required when source === 'album'. */
  albumId?: string;

  /** Optional capture-date range (ISO date strings, either side optional). */
  dateFrom?: string;
  dateTo?: string;

  layout?: GridLayout; // default 'single'
  fitMode?: FitMode; // default 'cover'
  objectPosition?: string; // default 'center'

  showOverlay?: boolean; // default false

  /** Photo selection ordering. Default 'random'. */
  order?: SelectionOrder;

  /** Exclude non-photo assets (e.g. screenshots) from candidates. Default false. */
  photosOnly?: boolean;

  /** Overlay text styling. Reuses the shared TypographyConfig. */
  overlayTypography?: TypographyConfig;
  /** Overlay band background color (hex). Default '#000000'. */
  overlayBackgroundColor?: string;
  /** Overlay band background opacity (0..1). Default 0.6. */
  overlayBackgroundOpacity?: number;

  /** Which overlay parts to render. */
  overlayContent?: OverlayContentToggles;

  /** Shared e-paper conversion fields (consumed by the preview pipeline). */
  conversionMode?: string;
  thresholdValue?: number;
}

export interface ImmichImage {
  assetId: string;
  /** Basename within the Asset_Cache. */
  filename: string;
  /** ISO capture date, from exifInfo.dateTimeOriginal. */
  captureDate?: string;
  /** Assembled "City, State, Country" (omits missing components). */
  location?: string;
}

export interface ImmichData {
  /** length === SLOT_COUNT[layout] */
  images: ImmichImage[];
  layout: GridLayout;
  fitMode: FitMode;
  objectPosition: string;
  showOverlay: boolean;
  /** Localized date formatter locale, baked at fetch time from ctx. */
  locale: string;

  /** Baked overlay text styling (single-layout only consumer). */
  overlayTypography?: TypographyConfig;
  /** Resolved overlay band background color (hex, default '#000000'). */
  overlayBackgroundColor: string;
  /** Resolved overlay band background opacity (0..1, default 0.6). */
  overlayBackgroundOpacity: number;
  /** Resolved overlay content toggles (defaults: date+location on). */
  overlayContent: Required<OverlayContentToggles>;

  /**
   * Localized placeholder text to render when `images` is empty. Set only for
   * the `memories` source with `memoriesFallback === 'none'` when the selected
   * day (and, defensively, any fallback) yielded no photos. When present,
   * `render` shows this text centered in the widget box instead of an image.
   */
  emptyMessage?: string;
}

/**
 * Number of photos each Grid_Layout requires.
 */
export const SLOT_COUNT: Record<GridLayout, number> = {
  single: 1,
  two_vertical: 2,
  two_horizontal: 2,
  grid_2x2: 4,
};

// ---------------------------------------------------------------------------
// HTTP client abstraction (for testability)
// ---------------------------------------------------------------------------

export interface ImmichHttpClient {
  /** GET request returning JSON */
  getJson<T>(url: string, headers: Record<string, string>): Promise<T>;
  /** POST request with a JSON body returning JSON */
  postJson<T>(
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<T>;
  /** GET request returning binary data */
  getBinary(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ data: Buffer; contentType: string }>;
}

/**
 * Injectable, deterministic dependencies for the provider. Defaults use the
 * real sources of nondeterminism (`Math.random`, the current wall clock) but
 * tests can override them to make random selection and the memories "today"
 * scope reproducible (Req 7.1).
 */
export interface ImmichProviderDeps {
  /** Source of randomness for photo selection. Default: `Math.random`. */
  random: () => number;
  /** Source of the current time (memories "today" scope). Default: `() => new Date()`. */
  now: () => Date;
}

/** Default dependencies backed by real randomness and the wall clock. */
export const defaultDeps: ImmichProviderDeps = {
  random: Math.random,
  now: () => new Date(),
};

/**
 * Default HTTP client using the global fetch API.
 */
export const defaultHttpClient: ImmichHttpClient = {
  async getJson<T>(url: string, headers: Record<string, string>): Promise<T> {
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`Immich API error: ${res.status} ${res.statusText} for ${url}`);
    }
    return (await res.json()) as T;
  },

  async postJson<T>(
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<T> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Immich API error: ${res.status} ${res.statusText} for ${url}`);
    }
    return (await res.json()) as T;
  },

  async getBinary(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ data: Buffer; contentType: string }> {
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`Immich download error: ${res.status} ${res.statusText} for ${url}`);
    }
    const contentType = res.headers.get('content-type') ?? 'image/jpeg';
    const arrayBuffer = await res.arrayBuffer();
    return { data: Buffer.from(arrayBuffer), contentType };
  },
};

// ---------------------------------------------------------------------------
// Immich API response types (relevant subsets)
// ---------------------------------------------------------------------------

interface ImmichMemory {
  id: string;
  assets: ImmichAssetRef[];
}

interface ImmichAssetRef {
  id: string;
  type: string;
  originalMimeType?: string;
  exifInfo?: ImmichExifInfo;
}

/**
 * Subset of Immich's `exifInfo` we consume. `dateTimeOriginal` backs the
 * Capture_Date; `city`/`state`/`country` back the Location_Text. All fields
 * are optional — Immich populates them only when the source data has them, and
 * list/search responses may omit `exifInfo` entirely.
 */
interface ImmichExifInfo {
  exifImageWidth?: number;
  exifImageHeight?: number;
  /** ISO capture date, the Capture_Date source. */
  dateTimeOriginal?: string;
  city?: string;
  state?: string;
  country?: string;
  /** Camera manufacturer, when present — backs the Photos_Only_Filter heuristic. */
  make?: string;
  /** Camera model, when present — backs the Photos_Only_Filter heuristic. */
  model?: string;
}

interface ImmichAlbumResponse {
  id: string;
  assets: ImmichAssetRef[];
}

/**
 * Shape of `POST /api/search/metadata`: the matching assets are nested under
 * `assets.items` alongside pagination metadata we don't need here.
 */
interface ImmichSearchResponse {
  assets: { items: ImmichAssetRef[] };
}

/**
 * Body accepted by `POST /api/search/metadata`. All filter fields are optional;
 * we always constrain to image assets and cap the result count with `size`.
 * `takenAfter`/`takenBefore` (the Date_Range_Filter mapping) are populated by
 * task 3.1 — the plumbing carries them through untouched for now.
 */
interface ImmichSearchBody {
  type: 'IMAGE';
  size: number;
  isFavorite?: boolean;
  albumIds?: string[];
  takenAfter?: string;
  takenBefore?: string;
}

/** Max assets requested per search; a generous pool for random selection. */
const SEARCH_PAGE_SIZE = 100;

// ---------------------------------------------------------------------------
// Connection resolution
// ---------------------------------------------------------------------------

/** Resolved Immich connection: a non-empty base URL and API key. */
export interface ImmichConnection {
  baseUrl: string;
  apiKey: string;
}

/**
 * Resolves the Immich connection from config, reading the current `serverUrl`
 * key and falling back to the legacy `immichUrl` key for backward
 * compatibility (Req 1.6). Throws a typed error naming the missing field —
 * before any network call — when the URL or API key is absent (Req 1.5).
 */
export function resolveConnection(config: ImmichConfig): ImmichConnection {
  const baseUrl = config.serverUrl ?? config.immichUrl;
  if (!baseUrl) {
    throw new Error('Immich provider: serverUrl is required');
  }
  if (!config.apiKey) {
    throw new Error('Immich provider: apiKey is required');
  }
  return { baseUrl, apiKey: config.apiKey };
}

// ---------------------------------------------------------------------------
// Cache directory management
// ---------------------------------------------------------------------------

/**
 * Resolves the cache directory path from env or default.
 * Ensures the directory exists.
 */
export function resolveCacheDir(): string {
  const dir = process.env.IMMICH_CACHE_DIR ?? './data/immich-cache';
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Builds a deterministic filename for a cached asset.
 * Uses the assetId directly with .jpg extension (most Immich assets are JPEG).
 * We update the extension based on actual content-type when downloading.
 */
function cacheFilename(assetId: string, mimeType: string): string {
  const ext = mimeExtension(mimeType);
  return `${assetId}${ext}`;
}

function mimeExtension(mimeType: string): string {
  if (mimeType.includes('png')) return '.png';
  if (mimeType.includes('webp')) return '.webp';
  if (mimeType.includes('gif')) return '.gif';
  return '.jpg';
}

// ---------------------------------------------------------------------------
// Candidate selection (source dispatch)
// ---------------------------------------------------------------------------

/**
 * Returns true for image-type assets. Immich assets carry a `type`
 * discriminator ('IMAGE' | 'VIDEO' | ...); we keep only images, and tolerate a
 * missing `type` (treated as image) for lenient list responses.
 */
function isImageAsset(asset: ImmichAssetRef): boolean {
  return !asset.type || asset.type === 'IMAGE';
}

/**
 * Photos_Only_Filter heuristic (Req 6.2, 6.3, 6.4): treats an asset as a
 * genuine photo when its `exifInfo` carries camera provenance — a non-empty
 * `make` or `model`. Applied only when `config.photosOnly` is enabled.
 *
 * - Camera EXIF present (non-empty `make` or `model`) → kept (Req 6.2).
 * - `exifInfo` present but lacks both `make` and `model` (typical of
 *   screenshots and generated images) → excluded (Req 6.3).
 * - `exifInfo` entirely absent → kept (lenient). List/search responses on
 *   older Immich versions may omit `exifInfo` altogether; treating "unknown"
 *   as a photo avoids over-filtering and dropping the whole pool (Req 6.4).
 */
export function isLikelyPhoto(asset: ImmichAssetRef): boolean {
  const exif = asset.exifInfo;
  if (!exif) {
    // Exif entirely absent → unknown; keep leniently so older Immich versions
    // aren't over-filtered.
    return true;
  }
  const make = exif.make?.trim();
  const model = exif.model?.trim();
  return Boolean(make || model);
}

/**
 * Resolves the `for` date (an `YYYY-MM-DD` string) that scopes the memories
 * query to a single calendar day.
 *
 * Immich's `GET /api/memories` returns a memory only when the `for` date falls
 * within the memory's show/hide window; when `for` is omitted the endpoint
 * returns memories for *every* day, which is why an unscoped query shows a mix
 * of unrelated days. We therefore always send a `for` date.
 *
 * - `thisDay` (default): today's date in the dashboard timezone, giving the
 *   classic "on this day" set anchored to today's month/day.
 * - `randomDay`: a random day within the past year (relative to today),
 *   selected via the injected `random` source so it is deterministic in tests.
 *   Any calendar day is reachable; the memory Immich returns is whichever
 *   "on this day" group covers that date.
 */
export function resolveMemoriesForDate(
  mode: MemoriesMode,
  now: Date,
  timezone: string,
  random: () => number,
): string {
  const today = dayjs(now).tz(timezone || 'UTC');
  if (mode === 'randomDay') {
    // Offset 0..364 days into the past so any day of the last year is reachable.
    const offset = Math.min(Math.floor(random() * 365), 364);
    return today.subtract(offset, 'day').format('YYYY-MM-DD');
  }
  return today.format('YYYY-MM-DD');
}

/**
 * Collects the candidate assets from a single day's memories.
 *
 * Issues `GET /api/memories?for=<date>` and flattens `assets[]` across all
 * returned memories (Req 2.2). The `for` date is required to scope the result
 * to one day — see `resolveMemoriesForDate`. `memoriesMode` (default
 * `thisDay`) selects today vs. a random past day.
 */
async function selectFromMemories(
  connection: ImmichConnection,
  config: ImmichConfig,
  client: ImmichHttpClient,
  now: Date,
  timezone: string,
  random: () => number,
): Promise<ImmichAssetRef[]> {
  const mode: MemoriesMode = config.memoriesMode ?? 'thisDay';
  const forDate = resolveMemoriesForDate(mode, now, timezone, random);
  return fetchMemoriesForDate(connection, client, forDate);
}

/**
 * Issues `GET /api/memories?for=<date>` for a specific calendar day and
 * flattens `assets[]` across all returned memories (Req 2.2). Returns an empty
 * array when the day has no memories. Shared by the primary memories selection
 * and the `randomDay` fallback so both hit the endpoint the same way.
 */
async function fetchMemoriesForDate(
  connection: ImmichConnection,
  client: ImmichHttpClient,
  forDate: string,
): Promise<ImmichAssetRef[]> {
  const url = `${connection.baseUrl}/api/memories?for=${forDate}`;
  const headers = { 'x-api-key': connection.apiKey };

  const memories = await client.getJson<ImmichMemory[]>(url, headers);
  if (!memories || memories.length === 0) {
    return [];
  }

  // Flatten assets across all returned memories (Req 2.2).
  return memories.flatMap((m) => m.assets ?? []);
}

/**
 * Returns true when a capture-date range is configured (either side present).
 * Used to decide whether album selection needs the search-backed path.
 */
function hasDateRange(config: ImmichConfig): boolean {
  return Boolean(config.dateFrom || config.dateTo);
}

/**
 * Runs a server-side metadata search (`POST /api/search/metadata`) and returns
 * the matched assets from `assets.items`. This is the shared path for the
 * favorites source and for date-range-filtered album queries — using the search
 * endpoint lets Immich apply favorite/album/date filtering server-side.
 *
 * `filters` supplies the source-specific constraints (`isFavorite`,
 * `albumIds`). The `type: 'IMAGE'` and `size` fields are always set here.
 *
 * The Date_Range_Filter is applied here (task 3.1): `config.dateFrom` maps to
 * `takenAfter` and `config.dateTo` maps to `takenBefore`, each included only
 * when its side is set and omitted otherwise (Req 3.2, 3.3). This is the sole
 * place the date range is threaded onto the search body, and only the
 * favorites and album sources reach it — the memories source uses
 * `GET /api/memories` and never calls `searchAssets`, so `takenAfter`/
 * `takenBefore` are never sent for memories (Req 3.4, 3.5; Property 5).
 */
async function searchAssets(
  connection: ImmichConnection,
  config: ImmichConfig,
  filters: Pick<ImmichSearchBody, 'isFavorite' | 'albumIds'>,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef[]> {
  const url = `${connection.baseUrl}/api/search/metadata`;
  const headers = { 'x-api-key': connection.apiKey };

  const body: ImmichSearchBody = {
    type: 'IMAGE',
    size: SEARCH_PAGE_SIZE,
    ...filters,
  };

  // Map the Date_Range_Filter onto the search body. Include each side only
  // when it is set so an unset side stays absent from the request (Req 3.2,
  // 3.3).
  if (config.dateFrom) {
    body.takenAfter = config.dateFrom;
  }
  if (config.dateTo) {
    body.takenBefore = config.dateTo;
  }

  const result = await client.postJson<ImmichSearchResponse>(url, headers, body);
  return result.assets?.items ?? [];
}

/**
 * Collects the candidate assets from a configured album.
 *
 * Requires `albumId` (Req 2.5). When no Date_Range_Filter is set, this issues
 * `GET /api/albums/{albumId}` and returns the embedded assets — the simplest
 * path (Req 2.4).
 *
 * When a Date_Range_Filter is set, filtering happens server-side via `POST
 * /api/search/metadata` with `albumIds: [albumId]` (the shared `searchAssets`
 * path), which maps `dateFrom`/`dateTo` onto `takenAfter`/`takenBefore`
 * (Req 3.2–3.4).
 */
async function selectFromAlbum(
  connection: ImmichConnection,
  config: ImmichConfig,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef[]> {
  if (!config.albumId) {
    throw new Error('Immich provider: albumId is required when source is "album"');
  }

  if (hasDateRange(config)) {
    // Date-range-aware, search-backed album path. searchAssets threads the
    // config's dateFrom/dateTo onto the body as takenAfter/takenBefore.
    return searchAssets(connection, config, { albumIds: [config.albumId] }, client);
  }

  const url = `${connection.baseUrl}/api/albums/${config.albumId}`;
  const headers = { 'x-api-key': connection.apiKey };

  const album = await client.getJson<ImmichAlbumResponse>(url, headers);
  const embedded = album.assets ?? [];
  if (embedded.length > 0) {
    return embedded;
  }

  // Some Immich versions omit the embedded `assets` array from the album-info
  // response (returning only album metadata such as `assetCount`). When the
  // album detail carries no assets, fall back to the server-side metadata
  // search scoped to this album so a populated album still yields candidates.
  return searchAssets(connection, config, { albumIds: [config.albumId] }, client);
}

/**
 * Collects the candidate assets from the user's favorited assets via the
 * server-side metadata search: `POST /api/search/metadata` with
 * `{ isFavorite: true, type: 'IMAGE', size }` (Req 2.3).
 *
 * The Date_Range_Filter (`takenAfter`/`takenBefore`) is layered onto the same
 * search body by `searchAssets` from the config's `dateFrom`/`dateTo`
 * (Req 3.2–3.4).
 */
async function selectFromFavorites(
  connection: ImmichConnection,
  config: ImmichConfig,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef[]> {
  return searchAssets(connection, config, { isFavorite: true }, client);
}

/**
 * Applies the shared candidate filters to a raw asset list: the image-only
 * filter (Req 2.6) and, when `config.photosOnly` is enabled, the
 * camera-provenance Photos_Only_Filter (Req 6.2–6.4). Returns the (possibly
 * empty) filtered pool without throwing — the empty-set decision is made by
 * the caller so the memories fallback can branch on an empty result.
 */
function filterCandidates(raw: ImmichAssetRef[], config: ImmichConfig): ImmichAssetRef[] {
  const images = raw.filter(isImageAsset);
  return config.photosOnly ? images.filter(isLikelyPhoto) : images;
}

/**
 * Resolves the candidate pool for the `memories` source, honoring the
 * configured Memories_Fallback when the selected day has no (filtered) photos.
 *
 * The primary attempt uses the normal memories selection (`selectFromMemories`,
 * scoped by `memoriesMode`). When that yields an empty filtered pool, the
 * fallback (`memoriesFallback`, default `none`) decides what happens next:
 * - `none`: return an empty pool. The caller renders a localized placeholder
 *   rather than throwing, so the empty day is a normal, non-error outcome.
 * - `randomDay`: retry memories for a single random past calendar day.
 * - `favorites`: draw from the user's favorites (same path as the favorites
 *   source).
 * - `album`: draw from `memoriesFallbackAlbumId` (same path as the album
 *   source), when configured.
 *
 * A fallback that also comes up empty degrades to an empty pool (placeholder)
 * rather than throwing, so a memories widget never freezes on a hard error for
 * an ordinary "nothing to show" situation.
 */
async function selectMemoriesWithFallback(
  connection: ImmichConnection,
  config: ImmichConfig,
  client: ImmichHttpClient,
  deps: { now: Date; timezone: string; random: () => number },
): Promise<ImmichAssetRef[]> {
  const primary = filterCandidates(
    await selectFromMemories(connection, config, client, deps.now, deps.timezone, deps.random),
    config,
  );
  if (primary.length > 0) {
    return primary;
  }

  const fallback: MemoriesFallback = config.memoriesFallback ?? 'none';
  switch (fallback) {
    case 'randomDay': {
      const forDate = resolveMemoriesForDate('randomDay', deps.now, deps.timezone, deps.random);
      return filterCandidates(await fetchMemoriesForDate(connection, client, forDate), config);
    }
    case 'favorites':
      return filterCandidates(await selectFromFavorites(connection, config, client), config);
    case 'album': {
      if (!config.memoriesFallbackAlbumId) {
        // No fallback album configured — nothing to draw from; render the
        // placeholder rather than throwing.
        return [];
      }
      const albumConfig: ImmichConfig = { ...config, albumId: config.memoriesFallbackAlbumId };
      return filterCandidates(await selectFromAlbum(connection, albumConfig, client), config);
    }
    case 'none':
    default:
      return [];
  }
}

/**
 * Selects candidate assets for the configured Image_Source and normalizes them
 * to image-only `ImmichAssetRef[]` (Req 2.1, 2.6). The per-source helpers only
 * gather raw assets; this dispatch applies the image-only filter and the
 * empty-set error centrally so every source benefits (Req 2.7).
 *
 * Throws a typed error naming an unknown source, and "no suitable image found"
 * when the (filtered) candidate set is empty.
 */
export async function selectCandidates(
  connection: ImmichConnection,
  config: ImmichConfig,
  client: ImmichHttpClient,
  memoriesDeps: { now: Date; timezone: string; random: () => number } = {
    now: new Date(),
    timezone: 'UTC',
    random: Math.random,
  },
): Promise<ImmichAssetRef[]> {
  // The memories source resolves its own candidate pool (including the
  // Memories_Fallback and filtering) so an empty day can degrade to a
  // placeholder instead of the hard "no suitable image found" error. It may
  // legitimately return an empty pool (fallback `none`); fetch() turns that
  // into a localized placeholder rather than throwing.
  if (config.source === 'memories') {
    return selectMemoriesWithFallback(connection, config, client, memoriesDeps);
  }

  let raw: ImmichAssetRef[];

  switch (config.source) {
    case 'album':
      raw = await selectFromAlbum(connection, config, client);
      break;
    case 'favorites':
      raw = await selectFromFavorites(connection, config, client);
      break;
    default:
      throw new Error(`Immich provider: unknown source "${config.source}"`);
  }

  // Image-only + optional Photos_Only filtering, shared across sources (Req
  // 2.6, 6.2–6.4).
  const photos = filterCandidates(raw, config);

  if (photos.length === 0) {
    throw new Error(
      `Immich provider: no suitable image found (source: ${config.source})`,
    );
  }

  return photos;
}

// ---------------------------------------------------------------------------
// Slot selection (random pick with repeat-to-fill)
// ---------------------------------------------------------------------------

/**
 * Selects exactly `n` items from `list` using the injected `random` source.
 *
 * The algorithm (per the design's fetch() spec) is: shuffle a copy of `list`,
 * take up to `n` distinct items, and — only if that is still short of `n` —
 * keep appending random picks from the pool until the result length === `n`.
 *
 * This upholds:
 * - Property 1 (selection count matches layout): the result always has exactly
 *   `n` items, regardless of how many candidates were supplied (Req 4.2, 4.4).
 * - Property 2 (distinctness before repetition): when `list.length >= n` all
 *   picked items are distinct; repetition happens only when `list.length < n`
 *   (Req 4.3, 4.4).
 *
 * Randomness is entirely driven by `random` (both the shuffle and the
 * repeat-to-fill picks), so selection is deterministic under an injected
 * source. `n <= 0` yields an empty array; a non-empty `list` is required to
 * fill any slots (callers pass the non-empty candidate set from
 * `selectCandidates`).
 */
export function pickWithRepeat<T>(list: T[], n: number, random: () => number): T[] {
  if (n <= 0) {
    return [];
  }

  // Maps a random draw to a valid index in `[0, length)`. `Math.random` is
  // documented as `[0, 1)`, but a `random()` that returns exactly `1.0` (which
  // some injected sources — and property-test generators — legitimately do)
  // would make `Math.floor(random() * length)` equal `length` and index out of
  // bounds, yielding `undefined`. Clamping the result to `length - 1` keeps the
  // shuffle and the repeat-to-fill picks total: every index is a real element
  // of the pool for any `random()` in `[0, 1]` inclusive.
  const randomIndex = (length: number): number =>
    Math.min(Math.floor(random() * length), length - 1);

  // Fisher-Yates shuffle over a copy so the input is left untouched.
  const shuffled = [...list];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }

  // Take up to `n` distinct items from the shuffled pool.
  const picked = shuffled.slice(0, n);

  // If still short (fewer candidates than slots), repeat random picks from the
  // pool until every slot is filled (Req 4.4).
  while (picked.length < n && shuffled.length > 0) {
    picked.push(shuffled[randomIndex(shuffled.length)]!);
  }

  return picked;
}

/**
 * Orders the candidate pool by the configured Selection_Order before slot
 * selection (Req 5.2–5.5).
 *
 * - `newest`: sort by `exifInfo.dateTimeOriginal` descending (most recent
 *   first), assets with a missing/invalid capture date sorting last (Req 5.3).
 * - `oldest`: sort ascending (least recent first), missing dates last
 *   (Req 5.4).
 * - `random` (default when unset, Req 5.5): leave the pool unchanged so the
 *   downstream shuffle in `pickWithRepeat` produces the current random
 *   behavior (Req 5.2).
 *
 * The sort is a pure function over data already present on each asset
 * (`exifInfo.dateTimeOriginal`) — it issues no requests and never throws. The
 * input array is left untouched (a copy is sorted for the date orders).
 */
export function applyOrder(
  candidates: ImmichAssetRef[],
  order: SelectionOrder = 'random',
): ImmichAssetRef[] {
  if (order === 'random') {
    return candidates;
  }

  // Parse a capture date into a comparable timestamp; missing/invalid dates
  // yield NaN so they can be forced to the end regardless of sort direction.
  const timestamp = (asset: ImmichAssetRef): number => {
    const raw = asset.exifInfo?.dateTimeOriginal;
    if (!raw) {
      return Number.NaN;
    }
    const t = new Date(raw).getTime();
    return Number.isNaN(t) ? Number.NaN : t;
  };

  const sorted = [...candidates];
  sorted.sort((a, b) => {
    const ta = timestamp(a);
    const tb = timestamp(b);
    const aMissing = Number.isNaN(ta);
    const bMissing = Number.isNaN(tb);
    // Missing dates always sort last, whichever direction (Req 5.3, 5.4).
    if (aMissing && bMissing) {
      return 0;
    }
    if (aMissing) {
      return 1;
    }
    if (bMissing) {
      return -1;
    }
    return order === 'newest' ? tb - ta : ta - tb;
  });
  return sorted;
}

/**
 * Selects exactly `n` items from an already-ordered `list` by taking the first
 * `n` distinct items (deterministic top-N), then — only if that is short of
 * `n` — repeating from the front of the pool until the result length === `n`.
 *
 * This is the `newest`/`oldest` counterpart to `pickWithRepeat`: it consumes
 * the order `applyOrder` produced instead of shuffling, so the top-`Slot_Count`
 * by capture date are chosen deterministically (Req 5.3, 5.4; Property E),
 * while preserving the same repeat-to-fill guarantee when the pool is shorter
 * than `n` (Req 5.6). `n <= 0` yields an empty array.
 */
export function pickTopWithRepeat<T>(list: T[], n: number): T[] {
  if (n <= 0) {
    return [];
  }

  const picked = list.slice(0, n);

  // Repeat from the front of the ordered pool until every slot is filled
  // (Req 5.6), mirroring pickWithRepeat's repeat-to-fill for short pools.
  let i = 0;
  while (picked.length < n && list.length > 0) {
    picked.push(list[i % list.length]!);
    i++;
  }

  return picked;
}

/**
 * Downloads the asset original to the local cache, skipping if already cached.
 * Returns the local file path and mime type.
 */
async function downloadAsset(
  connection: ImmichConnection,
  assetId: string,
  cacheDir: string,
  client: ImmichHttpClient,
): Promise<{ localPath: string; mimeType: string }> {
  // Check if already cached (any extension variant)
  const existing = findCachedFile(cacheDir, assetId);
  if (existing) {
    return existing;
  }

  const url = `${connection.baseUrl}/api/assets/${assetId}/original`;
  const headers = { 'x-api-key': connection.apiKey };

  const { data, contentType } = await client.getBinary(url, headers);

  const filename = cacheFilename(assetId, contentType);
  const localPath = path.join(cacheDir, filename);
  await writeFile(localPath, data);

  return { localPath, mimeType: contentType };
}

/**
 * Looks for an already-cached file for the given assetId.
 * We check common extensions since we use deterministic naming.
 */
function findCachedFile(
  cacheDir: string,
  assetId: string,
): { localPath: string; mimeType: string } | undefined {
  const extensions = ['.jpg', '.png', '.webp', '.gif'];
  for (const ext of extensions) {
    const filePath = path.join(cacheDir, `${assetId}${ext}`);
    if (existsSync(filePath)) {
      const mimeType =
        ext === '.png'
          ? 'image/png'
          : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
              ? 'image/gif'
              : 'image/jpeg';
      return { localPath: filePath, mimeType };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Capture overlay metadata assembly
// ---------------------------------------------------------------------------

/**
 * Assembles the Location_Text from an asset's `exifInfo`, joining the present
 * values of `city`, `state`, and `country` with `", "` and skipping any
 * empty/absent component (Req 6.5, 6.6). Returns `undefined` when no component
 * is present, so the overlay renders with no location rather than an empty
 * string or a dangling separator (Property 7).
 */
export function assembleLocation(exifInfo?: ImmichExifInfo): string | undefined {
  if (!exifInfo) {
    return undefined;
  }
  const parts = [exifInfo.city, exifInfo.state, exifInfo.country].filter(
    (part): part is string => Boolean(part && part.trim()),
  );
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/**
 * Assembles the per-image capture-overlay metadata (`captureDate`, `location`)
 * from an asset. `captureDate` comes from `exifInfo.dateTimeOriginal`
 * when present, else stays `undefined` so the overlay never renders an
 * invalid/empty date (Req 6.7). `location` is the joined city/state/country
 * (Req 6.5, 6.6). This reads only data already present on the asset —
 * backfilling missing exif is a separate step.
 */
function assembleImageMetadata(
  asset: ImmichAssetRef,
): Pick<ImmichImage, 'captureDate' | 'location'> {
  return {
    captureDate: asset.exifInfo?.dateTimeOriginal,
    location: assembleLocation(asset.exifInfo),
  };
}

/**
 * Returns true when an asset's `exifInfo` already carries at least one field
 * the Capture_Overlay consumes (`dateTimeOriginal`, `city`, `state`, or
 * `country`). When none are present the overlay would have nothing to show, so
 * the Provider backfills via `GET /api/assets/{id}` (Req 6.4, 6.5).
 */
function hasOverlayExif(asset: ImmichAssetRef): boolean {
  const exif = asset.exifInfo;
  if (!exif) {
    return false;
  }
  return Boolean(exif.dateTimeOriginal || exif.city || exif.state || exif.country);
}

/**
 * Backfills a picked asset's `exifInfo` when it is missing the fields the
 * Capture_Overlay needs. List/search responses can omit or under-populate
 * `exifInfo` depending on the Immich version, so — only when the overlay is
 * enabled — the Provider issues `GET /api/assets/{id}` for the asset to fetch
 * the full detail including `exifInfo` (design note, Req 6). Callers gate this
 * on `showOverlay && layout === 'single'`, so it runs for at most one asset and
 * stays negligible. Returns the asset with `exifInfo` merged in, or the asset
 * unchanged when it already has what the overlay needs.
 */
async function backfillExif(
  connection: ImmichConnection,
  asset: ImmichAssetRef,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef> {
  if (hasOverlayExif(asset)) {
    return asset;
  }

  const url = `${connection.baseUrl}/api/assets/${asset.id}`;
  const headers = { 'x-api-key': connection.apiKey };

  const detail = await client.getJson<ImmichAssetRef>(url, headers);
  return { ...asset, exifInfo: detail.exifInfo ?? asset.exifInfo };
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * Builds the resolved, image-independent fields of `ImmichData` from config and
 * the ProviderContext (layout/fit/overlay defaults, locale, overlay styling and
 * content toggles). Both the normal path and the empty-placeholder path spread
 * this so the two returns stay in sync; callers add `images` (and, for the
 * placeholder, `emptyMessage`).
 */
function buildBaseData(
  config: ImmichConfig,
  ctx: ProviderContext,
): Omit<ImmichData, 'images'> {
  return {
    layout: config.layout ?? 'single',
    fitMode: config.fitMode ?? 'cover',
    objectPosition: config.objectPosition ?? 'center',
    showOverlay: config.showOverlay ?? false,
    locale: ctx.locale ?? 'en',
    overlayTypography: config.overlayTypography,
    overlayBackgroundColor: config.overlayBackgroundColor ?? '#000000',
    overlayBackgroundOpacity: config.overlayBackgroundOpacity ?? 0.6,
    overlayContent: {
      date: config.overlayContent?.date ?? true,
      location: config.overlayContent?.location ?? true,
    },
  };
}

/**
 * Creates the Immich provider with a given HTTP client.
 * Separated for testability — tests inject a mock client.
 */
export function createImmichProvider(
  client: ImmichHttpClient = defaultHttpClient,
  deps: ImmichProviderDeps = defaultDeps,
): WidgetProvider<ImmichConfig, ImmichData> {
  const { random, now } = deps;

  return {
    type: 'immich',
    dataPolicy: 'remote',

    async fetch(config: ImmichConfig, _ctx: ProviderContext): Promise<ImmichData> {
      // Resolve the connection once, up front, so a missing URL/key fails with
      // a typed error before any network call (Req 1.5).
      const connection = resolveConnection(config);

      const cacheDir = resolveCacheDir();

      // Select image-only candidates for the configured source. Dispatch,
      // image-only filtering, and the empty-set error live in selectCandidates
      // (Req 2.1, 2.6, 2.7). The memories source needs the current time, the
      // dashboard timezone, and the random source to compute its `for` day.
      const candidates = await selectCandidates(connection, config, client, {
        now: now(),
        timezone: _ctx.timezone ?? 'UTC',
        random,
      });

      // Empty candidate pool: only the memories source reaches here (other
      // sources throw "no suitable image found" inside selectCandidates). It
      // means the selected day had no memories and the Memories_Fallback did
      // not (or chose not to) supply photos. Instead of failing the fetch —
      // which would freeze the widget on stale data — return an image-less
      // ImmichData carrying a localized placeholder that render() displays.
      if (candidates.length === 0) {
        return {
          ...buildBaseData(config, _ctx),
          images: [],
          emptyMessage: strings(_ctx.language as Language | undefined).immichNoMemories,
        };
      }

      // Resolve the layout once and derive the slot count from it, so both the
      // number of selected images and the returned data.layout agree (Req 4.2).
      const layout: GridLayout = config.layout ?? 'single';
      const slotCount = SLOT_COUNT[layout];

      // Order the candidate pool per the configured Selection_Order before slot
      // selection (Req 5.2–5.5). `random` (the default when unset) leaves the
      // pool untouched so the downstream shuffle preserves current behavior;
      // `newest`/`oldest` sort by capture date (missing dates last).
      const order: SelectionOrder = config.order ?? 'random';
      const ordered = applyOrder(candidates, order);

      // Pick exactly slotCount assets, repeating only to fill when the pool is
      // shorter than slotCount (Req 4.2–4.4, 5.6). The result always has
      // slotCount entries (Property 1, Property E). For `random` we keep the
      // existing shuffle; for `newest`/`oldest` we take the deterministic
      // top-N over the ordered pool (Req 5.2–5.4).
      const picked =
        order === 'random'
          ? pickWithRepeat(ordered, slotCount, random)
          : pickTopWithRepeat(ordered, slotCount);

      // Ensure the picked asset has the exifInfo the Capture_Overlay needs.
      // List/search responses may omit or under-populate exifInfo, so when the
      // overlay is enabled for the single layout we backfill the one picked
      // asset via GET /api/assets/{id} before assembling metadata (Req 6.4,
      // 6.5). This is bounded to at most one asset (single layout) and only
      // runs when a fetch is actually needed (design note, Req 6).
      const showOverlay = config.showOverlay ?? false;
      if (showOverlay && layout === 'single' && picked[0]) {
        picked[0] = await backfillExif(connection, picked[0], client);
      }

      // Download each picked asset's original into the Asset_Cache. The same
      // asset may be picked more than once when repeating to fill; downloading
      // is idempotent via the cache, but we dedupe by assetId to avoid
      // redundant work while still downloading each distinct asset at most once
      // (Req 4.6, 8.3; Property 9).
      const localPathByAssetId = new Map<string, string>();
      for (const asset of picked) {
        if (localPathByAssetId.has(asset.id)) {
          continue;
        }
        const { localPath } = await downloadAsset(connection, asset.id, cacheDir, client);
        localPathByAssetId.set(asset.id, localPath);
      }

      // Build one ImmichImage per slot (repeats included) so data.images has
      // exactly slotCount entries (Property 1). captureDate/location are
      // assembled from each asset's exifInfo — captureDate from
      // dateTimeOriginal when present (else undefined, Req 6.7) and location
      // from the joined city/state/country, omitting missing parts (Req 6.5,
      // 6.6).
      const images: ImmichImage[] = picked.map((asset) => ({
        assetId: asset.id,
        filename: path.basename(localPathByAssetId.get(asset.id)!),
        ...assembleImageMetadata(asset),
      }));

      return {
        ...buildBaseData(config, _ctx),
        images,
      };
    },

    render(data: ImmichData, _config: ImmichConfig): HtmlFragment {
      // Empty-day placeholder: the memories source with the `none` fallback
      // returns no images and a localized `emptyMessage`. Render a centered
      // text placeholder in the widget box instead of an (absent) image so the
      // display shows a friendly note rather than a blank region.
      if (data.images.length === 0 && data.emptyMessage) {
        return renderEmptyPlaceholder(data.emptyMessage);
      }

      // Pure, deterministic arrangement of the already-selected images
      // (Property 3). fetch() picked exactly SLOT_COUNT[layout] images; render
      // lays them out in the layout-specific grid (Req 4.5, 5.3–5.5).
      const containerStyle = gridContainerStyle(data.layout);

      // Each cell is an <img> served from the internal static route for the
      // immich-cache directory, with object-fit/object-position from data
      // (defaults baked in fetch: cover/center). All attribute values are
      // HTML-escaped via escapeAttr (Req 5.4, 5.5).
      const cells = data.images
        .map((image) => {
          const src = `/static/immich-cache/${image.filename}`;
          return `<img src="${escapeAttr(src)}" alt="Immich photo" style="width:100%;height:100%;object-fit:${escapeAttr(
            data.fitMode,
          )};object-position:${escapeAttr(data.objectPosition)}" />`;
        })
        .join('');

      // Capture overlay: single-layout only. Rendered only when showOverlay is
      // enabled AND the layout is 'single' AND the (single) image has a date
      // and/or location — never for multi-image layouts (Req 6.2, 6.3;
      // Property 6). The band text and its presence are derived purely from
      // data, keeping render() deterministic (Property 3).
      const overlay =
        data.showOverlay && data.layout === 'single'
          ? renderOverlayBand(data.images[0], data.locale, data)
          : '';

      return `<div style="${escapeAttr(containerStyle)}">${cells}${overlay}</div>`;
    },
  };
}

/**
 * Default Immich provider instance using the real HTTP client.
 */
export const immichProvider = createImmichProvider();

/**
 * Renders the empty-day placeholder: the localized "no memories" message
 * centered in the full widget box. Used when the memories source (fallback
 * `none`) finds no photos for the day. The text is HTML-escaped.
 */
function renderEmptyPlaceholder(message: string): HtmlFragment {
  const containerStyle =
    'width:100%;height:100%;display:flex;align-items:center;justify-content:center;' +
    'text-align:center;padding:8px;box-sizing:border-box';
  const textStyle = 'font-size:18px;color:#000;opacity:0.7';
  return `<div style="${escapeAttr(containerStyle)}"><span style="${escapeAttr(
    textStyle,
  )}">${escapeHtml(message)}</span></div>`;
}

/**
 * Returns the container CSS for a Grid_Layout. `single` is one full-box image
 * (no grid); the multi-image layouts use CSS grid with the row/column tracks
 * the design specifies (Req 4.5, 5.3):
 *
 * - `two_vertical`: two stacked rows.
 * - `two_horizontal`: two side-by-side columns.
 * - `grid_2x2`: a 2×2 grid.
 *
 * Every layout fills the widget box (`width:100%;height:100%`).
 */
function gridContainerStyle(layout: GridLayout): string {
  const base = 'width:100%;height:100%';
  switch (layout) {
    case 'two_vertical':
      return `${base};display:grid;grid-template-rows:1fr 1fr`;
    case 'two_horizontal':
      return `${base};display:grid;grid-template-columns:1fr 1fr`;
    case 'grid_2x2':
      return `${base};display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr`;
    case 'single':
    default:
      // position:relative anchors the absolutely-positioned Capture_Overlay
      // band to the single-image box (Req 6.2).
      return `${base};position:relative`;
  }
}

/**
 * The overlay's baked styling/content inputs, taken from `ImmichData`. Passed
 * to `renderOverlayBand` so the band's text style, background, and which parts
 * appear are all data-driven (Property A) rather than hardcoded.
 */
type OverlayStyleData = Pick<
  ImmichData,
  'overlayTypography' | 'overlayBackgroundColor' | 'overlayBackgroundOpacity' | 'overlayContent'
>;

/**
 * The previous default overlay text appearance (white, 12px), used when
 * `overlayTypography` is unset so existing widgets keep their look (Req 1.5,
 * Property B). The typography default `textColor` is black, so we do NOT fall
 * back to `typographyToCss` here — we emit the white-text default directly.
 */
const OVERLAY_DEFAULT_TEXT_STYLE = 'color:#fff;font-size:12px';

/**
 * Renders the Capture_Overlay band for the single-image layout. The band is an
 * absolutely-positioned strip at the bottom of the photo with a contrasting
 * semi-transparent background so the text stays legible after the e-paper
 * conversion (Req 1.4, 6.2, 6.8).
 *
 * Text style and band background are data-driven (Property A): the text style
 * comes from `typographyToCss(data.overlayTypography)` when set, else the
 * previous white/12px default (preserving current appearance, Req 1.5,
 * Property B); the band background is `rgba(<hex→rgb>, <opacity>)` from
 * `data.overlayBackgroundColor` / `data.overlayBackgroundOpacity` (defaults
 * `#000000` / `0.6`, baked at fetch), falling back to black on an invalid
 * color.
 *
 * Content honors `data.overlayContent` (Property G): the date is included only
 * when `overlayContent.date` is on AND a valid capture date is present (never
 * "Invalid Date", Req 6.7); the location only when `overlayContent.location`
 * is on AND a `location` exists (Req 7.3). Present parts
 * are joined with `" · "`, dropping the separator for absent parts (Req 7.2).
 * When no enabled part has metadata the band renders nothing at all so the
 * overlay never shows an empty strip (Req 7.7). All values are HTML-escaped.
 */
function renderOverlayBand(
  image: ImmichImage | undefined,
  locale: string,
  data: OverlayStyleData,
): string {
  if (!image) {
    return '';
  }

  const content = data.overlayContent;
  const parts: string[] = [];

  if (content.date) {
    const date = formatCaptureDate(image.captureDate, locale);
    if (date) {
      parts.push(date);
    }
  }
  if (content.location && image.location) {
    parts.push(image.location);
  }

  if (parts.length === 0) {
    return '';
  }

  const text = parts.join(' · ');

  // Text style: config-driven when overlayTypography is set; otherwise the
  // previous white/12px default (Req 1.5, Property B).
  const textStyle = data.overlayTypography
    ? typographyToCss(data.overlayTypography)
    : OVERLAY_DEFAULT_TEXT_STYLE;

  // Band background from the resolved color + opacity (defaults #000000/0.6
  // baked at fetch), falling back to black on an invalid color.
  const background = `background:${hexToRgba(
    data.overlayBackgroundColor,
    data.overlayBackgroundOpacity,
  )}`;

  const style =
    'position:absolute;left:0;right:0;bottom:0;padding:4px 8px;' +
    `${background};${textStyle}`;

  return `<div style="${escapeAttr(style)}">${escapeHtml(text)}</div>`;
}

/**
 * Converts a `#rrggbb` hex color plus an opacity (0..1) into a CSS
 * `rgba(r,g,b,opacity)` string for the overlay band background. Accepts hex
 * with or without a leading `#` and is case-insensitive; an absent or
 * malformed color falls back to black (`0,0,0`) so the band always renders a
 * legible backdrop. The opacity is clamped to `[0, 1]`, defaulting to `0.6`
 * when not a finite number.
 */
function hexToRgba(hex: string | undefined, opacity: number | undefined): string {
  const alpha = Number.isFinite(opacity) ? Math.min(Math.max(opacity as number, 0), 1) : 0.6;

  let r = 0;
  let g = 0;
  let b = 0;
  if (hex) {
    const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (match) {
      const value = parseInt(match[1]!, 16);
      r = (value >> 16) & 0xff;
      g = (value >> 8) & 0xff;
      b = value & 0xff;
    }
  }

  return `rgba(${r},${g},${b},${alpha})`;
}

/**
 * Formats a Capture_Date into a localized, human-readable medium date string
 * via `Intl.DateTimeFormat(locale, { dateStyle: 'medium' })` (Req 6.4).
 *
 * Returns `undefined` — so the caller omits the date entirely — when the input
 * is absent or is not a valid date, ensuring the overlay never renders an
 * "Invalid Date" (Req 6.7).
 */
function formatCaptureDate(captureDate: string | undefined, locale: string): string | undefined {
  if (!captureDate) {
    return undefined;
  }
  const parsed = new Date(captureDate);
  if (Number.isNaN(parsed.getTime())) {
    return undefined;
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(parsed);
}

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escapes text destined for an HTML text node (overlay band content). Unlike
 * `escapeAttr`, this does not need to escape quotes, but escaping `&`, `<`, and
 * `>` prevents any location text from being interpreted as markup.
 */
function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
