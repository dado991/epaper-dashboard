/**
 * Fixed layout template registry.
 *
 * Each template defines its slot count and grid geometry (row/col positions
 * and spans for each slot). Grid geometry is expressed as fractions of the
 * total resolution via row/col start/end using CSS-grid-style 1-based line
 * numbers. This is enough information for:
 *   - The HTML render-target (Task 7) to lay out a CSS grid.
 *   - The monochrome conversion pipeline (Task 9) to compute pixel bounding
 *     boxes for each slot from a dashboard's resolution.
 *
 * Adding a new template means adding one entry here — no changes elsewhere
 * (Requirement 2.1).
 */

export interface SlotGeometry {
  /** 1-based CSS grid column start line. */
  colStart: number;
  /** 1-based CSS grid column end line. */
  colEnd: number;
  /** 1-based CSS grid row start line. */
  rowStart: number;
  /** 1-based CSS grid row end line. */
  rowEnd: number;
}

export interface LayoutTemplate {
  /** Human-readable display name. */
  label: string;
  /** Number of slots available for widget assignment. */
  slotCount: number;
  /** Total number of grid columns. */
  columns: number;
  /** Total number of grid rows. */
  rows: number;
  /** Per-slot geometry, indexed 0..slotCount-1. */
  slots: SlotGeometry[];
}

/**
 * Registry key type. Using a const array + derived union gives us a single
 * source of truth: the array for runtime validation and the type for compile-
 * time checking.
 */
export const LAYOUT_TEMPLATE_KEYS = [
  'single',
  '2x1',
  '1x2',
  '1x3',
  '2x2',
  '1large2small',
  '2small1large',
] as const;

export type LayoutTemplateKey = (typeof LAYOUT_TEMPLATE_KEYS)[number];

export const LAYOUT_TEMPLATES: Record<LayoutTemplateKey, LayoutTemplate> = {
  /** Full-screen single widget. */
  single: {
    label: 'Single',
    slotCount: 1,
    columns: 1,
    rows: 1,
    slots: [{ colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 }],
  },

  /** Two widgets side by side (2 columns, 1 row). */
  '2x1': {
    label: '2 Columns',
    slotCount: 2,
    columns: 2,
    rows: 1,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
    ],
  },

  /** Two widgets stacked vertically (1 column, 2 rows). */
  '1x2': {
    label: '2 Rows',
    slotCount: 2,
    columns: 1,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
    ],
  },

  /** Three widgets stacked vertically (1 column, 3 rows). */
  '1x3': {
    label: '3 Rows',
    slotCount: 3,
    columns: 1,
    rows: 3,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
      { colStart: 1, colEnd: 2, rowStart: 3, rowEnd: 4 },
    ],
  },

  /** 2x2 grid (4 equal slots). */
  '2x2': {
    label: '2x2 Grid',
    slotCount: 4,
    columns: 2,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
      { colStart: 2, colEnd: 3, rowStart: 2, rowEnd: 3 },
    ],
  },

  /**
   * 1 large slot on the left + 2 small slots stacked on the right.
   * Grid: 2 columns, 2 rows. Large spans both rows in col 1.
   */
  '1large2small': {
    label: '1 Large + 2 Small (right)',
    slotCount: 3,
    columns: 2,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 3 }, // large (full height left)
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 }, // small top-right
      { colStart: 2, colEnd: 3, rowStart: 2, rowEnd: 3 }, // small bottom-right
    ],
  },

  /**
   * 2 small slots stacked on the left + 1 large slot on the right.
   * Grid: 2 columns, 2 rows. Large spans both rows in col 2.
   */
  '2small1large': {
    label: '2 Small + 1 Large (left)',
    slotCount: 3,
    columns: 2,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 }, // small top-left
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 }, // small bottom-left
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 3 }, // large (full height right)
    ],
  },
};

/**
 * Returns the slot count for a layout template key, or `undefined` if the
 * key is not a valid template.
 */
export function getSlotCount(templateKey: string): number | undefined {
  const template = LAYOUT_TEMPLATES[templateKey as LayoutTemplateKey];
  return template?.slotCount;
}

/**
 * Returns whether a given string is a valid layout template key.
 */
export function isValidLayoutTemplate(key: string): key is LayoutTemplateKey {
  return (LAYOUT_TEMPLATE_KEYS as readonly string[]).includes(key);
}
