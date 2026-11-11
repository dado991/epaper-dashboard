/**
 * Device_Profile control helpers shared by DeviceEdit / DeviceCreate.
 *
 * The Screen_Type_Preset map mirrors the backend `SCREEN_TYPE_PRESETS`
 * (backend/src/modules/devices/service.ts). Applying a preset in the form gives
 * immediate feedback; the backend also applies it authoritatively.
 */

export type ColorModel = '1bit-mono' | 'gray-4' | 'gray-16' | '7-color' | 'full-color';
export type ConversionAlgorithm =
  | 'none'
  | 'threshold'
  | 'dither'
  | 'grayscale4'
  | 'dither4'
  | 'grayscale16'
  | 'dither16'
  | 'palette7';
/** Standard image formats; any of them works with any panel (mirrors backend IMAGE_FORMATS). */
export type ImageFormat = 'png' | 'jpeg' | 'bmp24' | 'bmp8';
export type ScreenType = 'epaper' | 'eink' | 'oled' | 'lcd';

export interface ScreenTypePreset {
  colorModel: ColorModel;
  conversionAlgorithm: ConversionAlgorithm;
  imageFormat: ImageFormat;
}

/** Mirror of the backend SCREEN_TYPE_PRESETS (Requirement 1.5). */
export const SCREEN_TYPE_PRESETS: Record<ScreenType, ScreenTypePreset> = {
  epaper: { colorModel: '1bit-mono', conversionAlgorithm: 'dither', imageFormat: 'png' },
  eink: { colorModel: 'gray-16', conversionAlgorithm: 'dither16', imageFormat: 'png' },
  oled: { colorModel: '1bit-mono', conversionAlgorithm: 'dither', imageFormat: 'png' },
  lcd: { colorModel: 'full-color', conversionAlgorithm: 'none', imageFormat: 'png' },
};

export const COLOR_MODEL_OPTIONS: { value: ColorModel; label: string }[] = [
  { value: '1bit-mono', label: '1-bit mono' },
  { value: 'gray-4', label: '4-level gray' },
  { value: 'gray-16', label: '16-level gray' },
  { value: '7-color', label: '7-color (ACeP)' },
  { value: 'full-color', label: 'Full color' },
];

export const CONVERSION_ALGORITHM_OPTIONS: { value: ConversionAlgorithm; label: string }[] = [
  { value: 'none', label: 'None (pass-through)' },
  { value: 'threshold', label: 'Threshold' },
  { value: 'dither', label: 'Dither (mono)' },
  { value: 'grayscale4', label: 'Grayscale 4' },
  { value: 'dither4', label: 'Dither 4' },
  { value: 'grayscale16', label: 'Grayscale 16' },
  { value: 'dither16', label: 'Dither 16' },
  { value: 'palette7', label: 'Palette (7-color)' },
];

export const IMAGE_FORMAT_OPTIONS: { value: ImageFormat; label: string }[] = [
  { value: 'png', label: 'PNG' },
  { value: 'jpeg', label: 'JPEG' },
  { value: 'bmp24', label: 'BMP 24-bit' },
  { value: 'bmp8', label: 'BMP 8-bit' },
];

/** JPEG quality bounds and default (mirror the backend). */
export const JPEG_QUALITY_MIN = 1;
export const JPEG_QUALITY_MAX = 100;
export const JPEG_QUALITY_DEFAULT = 80;

/**
 * One-line, informational note about how a format behaves with the chosen
 * color model. Never blocks saving: every format works with every panel.
 */
export function imageFormatHint(colorModel: ColorModel, imageFormat: ImageFormat): string | null {
  if (imageFormat === 'jpeg' && colorModel !== 'full-color') {
    return 'JPEG is lossy and blurs dithered or few-color images; PNG or BMP keep them exact.';
  }
  if (imageFormat === 'bmp8' && colorModel === 'full-color') {
    return 'BMP 8-bit holds at most 256 colors, so a full-color image is reduced to 256 colors.';
  }
  if (imageFormat === 'bmp24' && colorModel !== 'full-color') {
    return 'BMP 24-bit stores 3 bytes per pixel; BMP 8-bit gives the same image in a third of the size.';
  }
  return null;
}

/** Render cadence (Phase 3, Req 3.1 / 3.2.1). */
export type RenderMode = 'lazy' | 'scheduled';

/**
 * Render_Mode options with a one-line description shown beneath the toggle for
 * the selected mode (design §3 GUI). The backend floor is [30, 86400] seconds.
 */
export const RENDER_MODE_OPTIONS: { value: RenderMode; label: string; description: string }[] = [
  {
    value: 'lazy',
    label: 'Lazy',
    description:
      'Render on demand when the device fetches its image, no faster than the minimum interval.',
  },
  {
    value: 'scheduled',
    label: 'Scheduled',
    description:
      'The server pre-renders on a timer so the device always gets a ready image on fetch.',
  },
];

/** Backend validation bounds for the per-device render floor (seconds). */
export const MIN_RENDER_INTERVAL_FLOOR = 30;
export const MIN_RENDER_INTERVAL_CEILING = 86400;

export const SCREEN_TYPE_OPTIONS: { value: ScreenType | ''; label: string }[] = [
  { value: '', label: 'Custom' },
  { value: 'epaper', label: 'E-paper' },
  { value: 'eink', label: 'E-ink' },
  { value: 'oled', label: 'OLED' },
  { value: 'lcd', label: 'LCD' },
];

/**
 * The conversion algorithms that make sense for each Color_Model. A device may
 * still be saved with any combination (the warning is advisory, per Req 1.10 /
 * 1.8.4); this table only drives the inline warning text.
 */
const SENSIBLE_ALGORITHMS: Record<ColorModel, ConversionAlgorithm[]> = {
  '1bit-mono': ['threshold', 'dither'],
  'gray-4': ['grayscale4', 'dither4'],
  'gray-16': ['grayscale16', 'dither16'],
  '7-color': ['palette7'],
  'full-color': ['none'],
};

const COLOR_MODEL_LABELS: Record<ColorModel, string> = {
  '1bit-mono': '1-bit mono',
  'gray-4': '4-level grayscale',
  'gray-16': '16-level grayscale',
  '7-color': '7-color',
  'full-color': 'full-color',
};

const ALGORITHM_LABELS: Record<ConversionAlgorithm, string> = {
  none: 'pass-through',
  threshold: 'threshold',
  dither: 'monochrome dither',
  grayscale4: '4-level grayscale',
  dither4: '4-level dither',
  grayscale16: '16-level grayscale',
  dither16: '16-level dither',
  palette7: '7-color palette',
};

/**
 * Returns a human-readable warning when the (colorModel, conversionAlgorithm)
 * pairing is a poor match, or null when the combination is sensible. Never
 * blocks the selection — the caller shows the string as advisory text
 * (Requirement 1.10 / 1.8.4).
 */
export function sensibleComboWarning(
  colorModel: ColorModel,
  conversionAlgorithm: ConversionAlgorithm,
): string | null {
  const sensible = SENSIBLE_ALGORITHMS[colorModel];
  if (!sensible) return null;
  if (sensible.includes(conversionAlgorithm)) return null;

  const modelLabel = COLOR_MODEL_LABELS[colorModel];
  const algoLabel = ALGORITHM_LABELS[conversionAlgorithm];
  const suggested = sensible.map((a) => ALGORITHM_LABELS[a]).join(' or ');
  return `${algoLabel} is an unusual choice for a ${modelLabel} panel — consider ${suggested} instead. You can still save this combination.`;
}
