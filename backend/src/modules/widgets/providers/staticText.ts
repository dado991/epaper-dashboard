import type { WidgetProvider, ProviderContext, HtmlFragment } from './types.js';
import { typographyToCss, type TypographyConfig } from './typography.js';

export interface StaticTextConfig extends TypographyConfig {
  text: string;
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
  dataPolicy: 'static',

  async fetch(config: StaticTextConfig, _ctx: ProviderContext): Promise<StaticTextData> {
    return { text: config.text };
  },

  render(data: StaticTextData, config: StaticTextConfig): HtmlFragment {
    const safeConfig = (config ?? {}) as StaticTextConfig;
    const css = typographyToCss(safeConfig);
    const text = data?.text ?? safeConfig.text ?? '';
    return `<div style="${css}; white-space: pre-wrap; overflow-wrap: anywhere;">${escapeHtml(text)}</div>`;
  },
};

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
