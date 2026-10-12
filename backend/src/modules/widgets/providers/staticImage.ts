import path from 'node:path';
import type { DbClient } from '../../../db/client.js';
import type { ConversionMode } from '../../render/conversion.js';
import { downloadAndStoreImage } from '../imageDownload.js';
import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

export interface StaticImageConfig {
  /** 'upload' | 'url' */
  imageSourceMode?: 'upload' | 'url';
  /** Remote URL (url mode only) */
  sourceUrl?: string;
  /** Resolved local file path (set by system, not user) */
  src?: string;
  alt?: string;
  objectFit?: 'contain' | 'cover' | 'fill' | 'none';
  objectPosition?: string;
  conversionMode?: ConversionMode;
  thresholdValue?: number;
}

export interface StaticImageData {
  src: string;
  alt: string;
  /**
   * sha256 hex digest of the stored image bytes, present for url-mode fetches
   * (Requirement 4.7). It makes the data — and therefore the render
   * fingerprint — change when the remote image content changes, even if the
   * stored path (`src`) stays the same. Absent in upload (static) mode.
   */
  contentHash?: string;
}

/**
 * Converts a filesystem path like `data/widget-images/5.png` or an absolute
 * path ending in `widget-images/<file>` into an HTTP-accessible path
 * `/static/widget-images/<file>` that the internal listener serves.
 * Returns the original value if it's already a URL or doesn't match.
 */
function toServableSrc(rawSrc: string): string {
  if (!rawSrc) return '';
  // Already an HTTP(S) URL — pass through
  if (rawSrc.startsWith('http://') || rawSrc.startsWith('https://')) return rawSrc;
  // Already a /static/ path — pass through
  if (rawSrc.startsWith('/static/')) return rawSrc;

  // Extract just the filename from a filesystem path like
  // "data/widget-images/5.png" or "/absolute/path/data/widget-images/5.png"
  const basename = path.basename(rawSrc);
  if (basename) {
    return `/static/widget-images/${basename}`;
  }
  return rawSrc;
}

/**
 * Static image widget provider.
 *
 * - UPLOAD mode (`static`): pure config, no network. The stored local path is
 *   passed through as data.
 * - URL mode (`remote`): re-downloads the image on every fetch via
 *   {@link downloadAndStoreImage} (download → validate → store, updating
 *   `config.src`), and returns a content hash of the stored bytes alongside the
 *   src/alt so the render fingerprint changes when the remote image content
 *   changes (Requirement 4.7). The re-download runs in the BACKEND via the
 *   widgets fetch step — the render service stays internet-free.
 *
 * The `db` and `widgetId` needed for the url-mode download are carried on the
 * {@link ProviderContext} (populated by the fetch step). If they are absent
 * (e.g. a preview-time call that supplies no DB handle), the url-mode fetch
 * falls back to passing through the stored path without re-downloading.
 */
export const staticImageProvider: WidgetProvider<StaticImageConfig, StaticImageData> = {
  type: 'static_image',
  // Upload mode is pure config (static); url mode fetches a remote image.
  resolveDataPolicy(config: StaticImageConfig): 'static' | 'remote' {
    return config.imageSourceMode === 'url' ? 'remote' : 'static';
  },

  async fetch(config: StaticImageConfig, ctx: ProviderContext): Promise<StaticImageData> {
    const alt = config.alt ?? '';

    // URL mode: re-download, validate and store the remote image, then return a
    // content hash of the stored bytes (Requirement 4.7). Needs a DB handle and
    // the widget id from the fetch step; both ride on the ProviderContext.
    if (config.imageSourceMode === 'url' && config.sourceUrl) {
      const db = ctx.db as DbClient | undefined;
      const widgetId = ctx.widgetId;
      if (db && typeof widgetId === 'number') {
        const { src, contentHash } = await downloadAndStoreImage(db, widgetId, config.sourceUrl);
        return { src: toServableSrc(src), alt, contentHash };
      }
      // No DB handle available (e.g. preview-time call): fall through to a
      // network-free pass-through of the current stored/source path.
    }

    // Upload mode (and the url-mode fallback): use the local stored path if
    // available; fall back to sourceUrl for url mode (covers the case where the
    // first download hasn't completed yet). No network call.
    const rawSrc = config.src || (config.imageSourceMode === 'url' ? config.sourceUrl : '') || '';
    const src = toServableSrc(rawSrc);
    return { src, alt };
  },

  render(data: StaticImageData, config: StaticImageConfig): HtmlFragment {
    // Resolve src: prefer data.src, fall back to config.src / config.sourceUrl
    const rawSrc = data?.src
      || config?.src
      || (config?.imageSourceMode === 'url' ? config?.sourceUrl : '')
      || '';
    // Ensure filesystem paths are converted to HTTP-accessible paths
    const src = toServableSrc(rawSrc);
    if (!src) {
      return `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#999;font-size:14px;">No image available</div>`;
    }
    const objectFit = config?.objectFit ?? 'contain';
    const objectPosition = config?.objectPosition ?? 'center';
    const alt = data?.alt ?? config?.alt ?? '';
    return `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" style="width:100%;height:100%;object-fit:${objectFit};object-position:${objectPosition}" />`;
  },
};

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
