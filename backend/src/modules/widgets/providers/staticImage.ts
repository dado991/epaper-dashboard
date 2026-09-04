import path from 'node:path';
import type { ConversionMode } from '../../render/conversion.js';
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
 * Static image widget provider. Resolves immediately without any external
 * network call (Requirement 3.2). The image URL/path is stored in config
 * and passed through as data — actual fetching/caching of remote images
 * is handled by the background download in the widget service.
 */
export const staticImageProvider: WidgetProvider<StaticImageConfig, StaticImageData> = {
  type: 'static_image',

  async fetch(config: StaticImageConfig, _ctx: ProviderContext): Promise<StaticImageData> {
    // Use local stored path if available; fall back to sourceUrl for URL mode
    // (covers the case where background download hasn't completed yet)
    const rawSrc = config.src || (config.imageSourceMode === 'url' ? config.sourceUrl : '') || '';
    // Convert filesystem paths to HTTP-accessible paths served by the internal listener
    const src = toServableSrc(rawSrc);
    return { src, alt: config.alt ?? '' };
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
