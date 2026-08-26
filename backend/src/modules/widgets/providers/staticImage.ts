import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

export interface StaticImageConfig {
  /** 'upload' | 'url' */
  imageSourceMode?: 'upload' | 'url';
  /** Remote URL (url mode only) */
  sourceUrl?: string;
  /** Resolved local file path (set by system, not user) */
  src: string;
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
 * would be handled by the backend separately if needed.
 */
export const staticImageProvider: WidgetProvider<StaticImageConfig, StaticImageData> = {
  type: 'static_image',

  async fetch(config: StaticImageConfig, _ctx: ProviderContext): Promise<StaticImageData> {
    return { src: config.src, alt: config.alt ?? '' };
  },

  render(data: StaticImageData, config: StaticImageConfig): HtmlFragment {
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
