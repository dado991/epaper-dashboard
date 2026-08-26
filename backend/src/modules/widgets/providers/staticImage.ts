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
  conversionMode?: 'threshold' | 'dither';
  thresholdValue?: number;
}

export interface StaticImageData {
  src: string;
  alt: string;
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
    const src = config.src || (config.imageSourceMode === 'url' ? config.sourceUrl : '') || '';
    return { src, alt: config.alt ?? '' };
  },

  render(data: StaticImageData, config: StaticImageConfig): HtmlFragment {
    if (!data.src) {
      return `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#999;font-size:14px;">No image available</div>`;
    }
    const objectFit = config.objectFit ?? 'contain';
    const objectPosition = config.objectPosition ?? 'center';
    return `<img src="${escapeAttr(data.src)}" alt="${escapeAttr(data.alt)}" style="width:100%;height:100%;object-fit:${objectFit};object-position:${objectPosition}" />`;
  },
};

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
