export interface TypographyConfig {
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
  textColor?: string;
}

export const FONT_FAMILIES = [
  'System Default',
  'Inter',
  'Roboto Slab',
  'Bitter',
  'IBM Plex Sans',
  'IBM Plex Mono',
  'Literata',
  'Archivo',
  'Space Grotesk',
  'Public Sans',
  'JetBrains Mono',
  'Lora',
  'VT323',
  'Bebas Neue',
] as const;

/**
 * Generic CSS fallback category per family, so text degrades to a visually
 * similar system font when a webfont fails to load, instead of always falling
 * back to sans-serif. Families not listed here default to sans-serif.
 */
export const FONT_FALLBACKS: Record<string, 'serif' | 'monospace' | 'sans-serif'> = {
  'Roboto Slab': 'serif',
  Bitter: 'serif',
  Literata: 'serif',
  Lora: 'serif',
  'IBM Plex Mono': 'monospace',
  'JetBrains Mono': 'monospace',
  VT323: 'monospace',
};

export const TYPOGRAPHY_DEFAULTS: Required<TypographyConfig> = {
  fontFamily: 'System Default',
  fontSize: 16,
  fontWeight: 'normal',
  textAlign: 'left',
  textColor: '#000000',
};

/**
 * Resolves a font family name to a CSS-usable value.
 * 'System Default' maps to the sans-serif system stack.
 */
export function resolveFontFamily(family: string | undefined): string {
  const resolved = family ?? TYPOGRAPHY_DEFAULTS.fontFamily;
  if (resolved === 'System Default') {
    return "system-ui, -apple-system, 'Noto Color Emoji', sans-serif";
  }
  const generic = FONT_FALLBACKS[resolved] ?? 'sans-serif';
  return `'${resolved}', 'Noto Color Emoji', ${generic}`;
}

/**
 * Converts a TypographyConfig (with defaults applied) into an inline CSS string.
 */
export function typographyToCss(config: TypographyConfig): string {
  const fontSize = config.fontSize ?? TYPOGRAPHY_DEFAULTS.fontSize;
  const fontWeight = config.fontWeight ?? TYPOGRAPHY_DEFAULTS.fontWeight;
  const textAlign = config.textAlign ?? TYPOGRAPHY_DEFAULTS.textAlign;
  const textColor = config.textColor ?? TYPOGRAPHY_DEFAULTS.textColor;
  const fontFamily = resolveFontFamily(config.fontFamily);

  return `font-family:${fontFamily};font-size:${fontSize}px;font-weight:${fontWeight};text-align:${textAlign};color:${textColor}`;
}
