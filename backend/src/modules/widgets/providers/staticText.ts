import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';

export interface StaticTextConfig {
  text: string;
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
}

export interface StaticTextData {
  text: string;
}

/**
 * Static text widget provider. Resolves immediately without any external
 * network call (Requirement 3.2).
 */
export const staticTextProvider: WidgetProvider<StaticTextConfig, StaticTextData> = {
  type: 'static_text',

  async fetch(config: StaticTextConfig, _ctx: ProviderContext): Promise<StaticTextData> {
    return { text: config.text };
  },

  render(data: StaticTextData, config: StaticTextConfig): HtmlFragment {
    const fontSize = config.fontSize ?? 16;
    const fontWeight = config.fontWeight ?? 'normal';
    const textAlign = config.textAlign ?? 'left';
    return `<div style="font-size:${fontSize}px;font-weight:${fontWeight};text-align:${textAlign}">${escapeHtml(data.text)}</div>`;
  },
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
