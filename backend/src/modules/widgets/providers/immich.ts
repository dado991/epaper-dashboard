import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

// ---------------------------------------------------------------------------
// Config & Data shapes
// ---------------------------------------------------------------------------

export type ImmichSource = 'memories' | 'favorites' | 'album';
export type GridLayout = 'single' | 'two_vertical' | 'two_horizontal' | 'grid_2x2';
export type FitMode = 'cover' | 'contain' | 'fill';

export interface ImmichConfig {
  /** Base URL of the Immich instance, e.g. 'http://192.168.1.50:2283'. */
  serverUrl: string;
  /** Legacy key still honored for backward compatibility. */
  immichUrl?: string;
  /** API key for the x-api-key header. */
  apiKey: string;

  source: ImmichSource;
  /** Required when source === 'album'. */
  albumId?: string;

  /** Optional capture-date range (ISO date strings, either side optional). */
  dateFrom?: string;
  dateTo?: string;

  layout?: GridLayout; // default 'single'
  fitMode?: FitMode; // default 'cover'
  objectPosition?: string; // default 'center'

  showOverlay?: boolean; // default false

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
  exifInfo?: { exifImageWidth?: number; exifImageHeight?: number };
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
 * Collects the candidate assets from today's memories.
 * `GET /api/memories`; flatten `assets[]` across all memories (Req 2.2).
 */
async function selectFromMemories(
  connection: ImmichConnection,
  _config: ImmichConfig,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef[]> {
  const url = `${connection.baseUrl}/api/memories`;
  const headers = { 'x-api-key': connection.apiKey };

  const memories = await client.getJson<ImmichMemory[]>(url, headers);
  if (!memories || memories.length === 0) {
    return [];
  }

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
  return album.assets ?? [];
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
): Promise<ImmichAssetRef[]> {
  let raw: ImmichAssetRef[];

  switch (config.source) {
    case 'memories':
      raw = await selectFromMemories(connection, config, client);
      break;
    case 'album':
      raw = await selectFromAlbum(connection, config, client);
      break;
    case 'favorites':
      raw = await selectFromFavorites(connection, config, client);
      break;
    default:
      throw new Error(`Immich provider: unknown source "${config.source}"`);
  }

  // Image-only filter, applied centrally so all sources benefit (Req 2.6).
  const images = raw.filter(isImageAsset);

  if (images.length === 0) {
    throw new Error(
      `Immich provider: no suitable image found (source: ${config.source})`,
    );
  }

  return images;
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

  // Fisher-Yates shuffle over a copy so the input is left untouched.
  const shuffled = [...list];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }

  // Take up to `n` distinct items from the shuffled pool.
  const picked = shuffled.slice(0, n);

  // If still short (fewer candidates than slots), repeat random picks from the
  // pool until every slot is filled (Req 4.4).
  while (picked.length < n && shuffled.length > 0) {
    picked.push(shuffled[Math.floor(random() * shuffled.length)]!);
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
// Provider implementation
// ---------------------------------------------------------------------------

/**
 * Creates the Immich provider with a given HTTP client.
 * Separated for testability — tests inject a mock client.
 */
export function createImmichProvider(
  client: ImmichHttpClient = defaultHttpClient,
  deps: ImmichProviderDeps = defaultDeps,
): WidgetProvider<ImmichConfig, ImmichData> {
  const { random } = deps;

  return {
    type: 'immich',

    async fetch(config: ImmichConfig, _ctx: ProviderContext): Promise<ImmichData> {
      // Resolve the connection once, up front, so a missing URL/key fails with
      // a typed error before any network call (Req 1.5).
      const connection = resolveConnection(config);

      const cacheDir = resolveCacheDir();

      // Select image-only candidates for the configured source. Dispatch,
      // image-only filtering, and the empty-set error live in selectCandidates
      // (Req 2.1, 2.6, 2.7).
      const candidates = await selectCandidates(connection, config, client);

      // Resolve the layout once and derive the slot count from it, so both the
      // number of selected images and the returned data.layout agree (Req 4.2).
      const layout: GridLayout = config.layout ?? 'single';
      const slotCount = SLOT_COUNT[layout];

      // Pick exactly slotCount assets, distinct before repeating and repeating
      // only to fill when candidates < slotCount (Req 4.2–4.4). The result
      // always has slotCount entries (Property 1).
      const picked = pickWithRepeat(candidates, slotCount, random);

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
      // exactly slotCount entries (Property 1). captureDate/location are left
      // undefined here — they are assembled by a later task (Req 4.5).
      const images: ImmichImage[] = picked.map((asset) => ({
        assetId: asset.id,
        filename: path.basename(localPathByAssetId.get(asset.id)!),
      }));

      return {
        images,
        layout,
        fitMode: config.fitMode ?? 'cover',
        objectPosition: config.objectPosition ?? 'center',
        showOverlay: config.showOverlay ?? false,
        locale: _ctx.locale ?? 'en',
      };
    },

    render(data: ImmichData, _config: ImmichConfig): HtmlFragment {
      // Serve via the internal static route for the immich-cache directory.
      const first = data.images[0];
      const src = first ? `/static/immich-cache/${first.filename}` : '';
      return `<img src="${escapeAttr(src)}" alt="Immich photo" style="width:100%;height:100%;object-fit:${escapeAttr(
        data.fitMode,
      )};object-position:${escapeAttr(data.objectPosition)}" />`;
    },
  };
}

/**
 * Default Immich provider instance using the real HTTP client.
 */
export const immichProvider = createImmichProvider();

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
