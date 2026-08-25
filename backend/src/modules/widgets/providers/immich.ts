import { existsSync, mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

// ---------------------------------------------------------------------------
// Config & Data shapes
// ---------------------------------------------------------------------------

export interface ImmichConfig {
  /** Base URL of the Immich instance, e.g. 'http://192.168.1.50:2283' */
  immichUrl: string;
  /** Immich API key used in the x-api-key header */
  apiKey: string;
  /** Source of the image: 'memories' (today's memories) or 'album' (specific album) */
  source: 'memories' | 'album';
  /** Required when source is 'album' */
  albumId?: string;
}

export interface ImmichData {
  assetId: string;
  localPath: string;
  mimeType: string;
  width?: number;
  height?: number;
}

// ---------------------------------------------------------------------------
// HTTP client abstraction (for testability)
// ---------------------------------------------------------------------------

export interface ImmichHttpClient {
  /** GET request returning JSON */
  getJson<T>(url: string, headers: Record<string, string>): Promise<T>;
  /** GET request returning binary data */
  getBinary(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ data: Buffer; contentType: string }>;
}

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
// Core fetch logic
// ---------------------------------------------------------------------------

/**
 * Selects an asset from today's memories. Returns undefined if no memories
 * are available for today.
 */
async function fetchFromMemories(
  config: ImmichConfig,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef | undefined> {
  const url = `${config.immichUrl}/api/memories`;
  const headers = { 'x-api-key': config.apiKey };

  const memories = await client.getJson<ImmichMemory[]>(url, headers);

  if (!memories || memories.length === 0) {
    return undefined;
  }

  // Collect all assets from all memories, filtering to images only
  const allAssets = memories.flatMap((m) =>
    m.assets.filter((a) => !a.type || a.type === 'IMAGE'),
  );

  if (allAssets.length === 0) {
    return undefined;
  }

  // Pick a random asset from today's memories
  const idx = Math.floor(Math.random() * allAssets.length);
  return allAssets[idx];
}

/**
 * Selects a random asset from a configured album.
 */
async function fetchFromAlbum(
  config: ImmichConfig,
  client: ImmichHttpClient,
): Promise<ImmichAssetRef | undefined> {
  if (!config.albumId) {
    throw new Error('Immich provider: albumId is required when source is "album"');
  }

  const url = `${config.immichUrl}/api/albums/${config.albumId}`;
  const headers = { 'x-api-key': config.apiKey };

  const album = await client.getJson<ImmichAlbumResponse>(url, headers);

  if (!album.assets || album.assets.length === 0) {
    return undefined;
  }

  // Filter to images only
  const images = album.assets.filter((a) => !a.type || a.type === 'IMAGE');
  if (images.length === 0) {
    return undefined;
  }

  const idx = Math.floor(Math.random() * images.length);
  return images[idx];
}

/**
 * Downloads the asset original to the local cache, skipping if already cached.
 * Returns the local file path and mime type.
 */
async function downloadAsset(
  config: ImmichConfig,
  assetId: string,
  cacheDir: string,
  client: ImmichHttpClient,
): Promise<{ localPath: string; mimeType: string }> {
  // Check if already cached (any extension variant)
  const existing = findCachedFile(cacheDir, assetId);
  if (existing) {
    return existing;
  }

  const url = `${config.immichUrl}/api/assets/${assetId}/original`;
  const headers = { 'x-api-key': config.apiKey };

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
): WidgetProvider<ImmichConfig, ImmichData> {
  return {
    type: 'immich',

    async fetch(config: ImmichConfig, _ctx: ProviderContext): Promise<ImmichData> {
      const cacheDir = resolveCacheDir();

      let asset: ImmichAssetRef | undefined;

      if (config.source === 'memories') {
        asset = await fetchFromMemories(config, client);
      } else if (config.source === 'album') {
        asset = await fetchFromAlbum(config, client);
      } else {
        throw new Error(`Immich provider: unknown source "${config.source}"`);
      }

      if (!asset) {
        throw new Error(
          `Immich provider: no suitable image found (source: ${config.source})`,
        );
      }

      const { localPath, mimeType } = await downloadAsset(
        config,
        asset.id,
        cacheDir,
        client,
      );

      return {
        assetId: asset.id,
        localPath,
        mimeType,
        width: asset.exifInfo?.exifImageWidth,
        height: asset.exifInfo?.exifImageHeight,
      };
    },

    render(data: ImmichData, _config: ImmichConfig): HtmlFragment {
      // Serve via the internal static route for the immich-cache directory.
      // The filename is the last segment of the localPath.
      const filename = path.basename(data.localPath);
      const src = `/static/immich-cache/${filename}`;
      return `<img src="${escapeAttr(src)}" alt="Immich photo" style="width:100%;height:100%;object-fit:cover" />`;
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
