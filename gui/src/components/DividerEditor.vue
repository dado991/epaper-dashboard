<script setup lang="ts">
/**
 * Divider_Editor — authors a Layout's Divider_Percentages for a chosen
 * Base_Preset (Flexible Layouts, Req 5 + 6).
 *
 * The editor exposes, per multi-track axis, a draggable divider between every
 * pair of adjacent tracks plus an editable numeric percentage input for each
 * track (Req 5.1). For the `single` preset there is exactly one track per axis,
 * so no dividers and no inputs are shown (Req 5.2). Pointer Events drive the
 * drag so mouse and touch share one code path.
 *
 * Drag/entry math lives in the pure `dividerMath.ts` helpers (snap → clamp →
 * complement, held at the Minimum_Region_Size boundary); this component only
 * wires pointer/input events to them and keeps the two complementary tracks of
 * a divided pair summing to their shared span (Req 5.3–5.7, 5.10).
 *
 * For the spanning-slot presets (`1large2small`, `2small1large`) the horizontal
 * divider edits only the split column's row Region — which, because the whole
 * grid shares one `rowSizes` array and the large slot spans both rows, is the
 * same `rowSizes` array; the spanning slot ignores the internal row line, so
 * its visual share is untouched (Req 5.8).
 *
 * Preview_Panel renders the base-preset slots via CSS grid using the live
 * `columnSizes`/`rowSizes` as `fr` tracks, inside a rectangle whose dimensions
 * come from the Device_Preview_Selector (Default = 400×240 portrait, or an
 * enrolled device's resolution/orientation). The selector only changes the
 * preview rectangle; it never binds the layout to a device (Req 6.1–6.7).
 *
 * Requirements: 5.1, 5.2, 5.8, 5.10, 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { AppSelect } from './controls';
import { SNAP_STEP, MIN_REGION_SIZE, snap, clamp } from './dividerMath';
import { listDevices, type Device, type DividerPercentages, type LayoutTemplate } from '../api';

const props = withDefaults(
  defineProps<{
    /** Live divider percentages (v-model). */
    modelValue: DividerPercentages;
    /** The chosen base preset key (one of the seven). */
    basePresetKey: string;
    /** The base preset geometry (columns/rows/slots) — structure, not sizing. */
    template: LayoutTemplate;
    /**
     * Optional injected device list (primarily for tests). When omitted the
     * editor fetches enrolled devices via `listDevices()`.
     */
    devices?: Device[];
  }>(),
  {
    devices: undefined,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: DividerPercentages];
}>();

// --- Divider percentages working copy -------------------------------------
// We mirror the two axes locally and emit a fresh object on every change so the
// parent's v-model stays in sync without us mutating its prop in place.
const columnSizes = ref<number[]>([...props.modelValue.columnSizes]);
const rowSizes = ref<number[]>([...props.modelValue.rowSizes]);

watch(
  () => props.modelValue,
  (next) => {
    columnSizes.value = [...next.columnSizes];
    rowSizes.value = [...next.rowSizes];
  },
  { deep: true },
);

function emitSizes(): void {
  emit('update:modelValue', {
    columnSizes: [...columnSizes.value],
    rowSizes: [...rowSizes.value],
  });
}

type Axis = 'column' | 'row';

function sizesFor(axis: Axis): number[] {
  return axis === 'column' ? columnSizes.value : rowSizes.value;
}

const columnCount = computed(() => props.template.columns);
const rowCount = computed(() => props.template.rows);

/** An axis is editable (shows dividers + inputs) only when it has >1 track. */
const hasColumnDividers = computed(() => columnCount.value > 1);
const hasRowDividers = computed(() => rowCount.value > 1);
const hasAnyDividers = computed(() => hasColumnDividers.value || hasRowDividers.value);

/** Width (px) of a divider handle; also its fixed grid-track size. */
const HANDLE_SIZE = 8;

/**
 * Builds an explicit grid template that interleaves the proportional track
 * `fr` sizes with fixed-size handle tracks, e.g. for 3 tracks:
 *   `p1fr {HANDLE}px p2fr {HANDLE}px p3fr`.
 *
 * The handles are real grid tracks (not auto-placed into implicit rows), so the
 * bar's total size stays constant and only the track *segments* grow/shrink
 * with their percentage — the handle thickness never changes (fixes the
 * "slider changes size at extreme values" artifact).
 */
function interleavedTemplate(sizes: number[]): string {
  const parts: string[] = [];
  sizes.forEach((p, i) => {
    parts.push(`${p}fr`);
    if (i < sizes.length - 1) {
      parts.push(`${HANDLE_SIZE}px`);
    }
  });
  return parts.join(' ');
}

const columnBarTemplate = computed(() => interleavedTemplate(columnSizes.value));
const rowBarTemplate = computed(() => interleavedTemplate(rowSizes.value));

// --- Invalid-entry flags (Req 5.10) ---------------------------------------
// Keyed `${axis}:${index}`; set true when a rejected numeric entry is typed,
// cleared on the next valid entry. The track keeps its last valid value.
const invalidInputs = reactive<Record<string, boolean>>({});

function inputKey(axis: Axis, index: number): string {
  return `${axis}:${index}`;
}

function isInvalid(axis: Axis, index: number): boolean {
  return invalidInputs[inputKey(axis, index)] === true;
}

// --- Numeric input handling (Req 5.4, 5.10) -------------------------------
/**
 * Applies a typed value to track `index` on `axis`, distributing the delta onto
 * the adjacent track so the pair's shared span is preserved. Rejects
 * non-numeric/empty/out-of-range entries, keeping the last valid value and
 * flagging the input (Req 5.10).
 */
function onNumericInput(axis: Axis, index: number, raw: string): void {
  const key = inputKey(axis, index);
  const sizes = sizesFor(axis);
  // The track this input pairs with across its divider: prefer the next track,
  // falling back to the previous one for the last track in the Region.
  const partner = index + 1 < sizes.length ? index + 1 : index - 1;
  if (partner < 0) {
    return;
  }
  const trimmed = raw.trim();
  const value = Number(trimmed);
  const span = (sizes[index] ?? 0) + (sizes[partner] ?? 0);
  const max = span - MIN_REGION_SIZE;
  if (trimmed === '' || !Number.isFinite(value) || value < MIN_REGION_SIZE || value > max) {
    invalidInputs[key] = true;
    return;
  }
  invalidInputs[key] = false;
  const nextSizes = [...sizes];
  nextSizes[index] = value;
  nextSizes[partner] = span - value;
  writeAxis(axis, nextSizes);
}

function writeAxis(axis: Axis, next: number[]): void {
  if (axis === 'column') {
    columnSizes.value = next;
  } else {
    rowSizes.value = next;
  }
  emitSizes();
}

// --- Drag handling via Pointer Events (Req 5.3, 5.5, 5.7) -----------------
interface DragState {
  axis: Axis;
  /** The divider between track `index` and `index + 1`. */
  index: number;
  /** The axis container element (for measuring pointer position). */
  rect: DOMRect;
}

const dragState = ref<DragState | null>(null);
const columnTrackEl = ref<HTMLElement | null>(null);
const rowTrackEl = ref<HTMLElement | null>(null);

function onDividerPointerDown(axis: Axis, index: number, event: PointerEvent): void {
  const container = axis === 'column' ? columnTrackEl.value : rowTrackEl.value;
  if (!container) {
    return;
  }
  const target = event.target as HTMLElement;
  target.setPointerCapture?.(event.pointerId);
  dragState.value = { axis, index, rect: container.getBoundingClientRect() };
  event.preventDefault();
}

function onDividerPointerMove(event: PointerEvent): void {
  const state = dragState.value;
  if (!state) {
    return;
  }
  const sizes = sizesFor(state.axis);
  const { index } = state;
  const partner = index + 1;
  if (partner >= sizes.length) {
    return;
  }
  // Pointer position as a percentage along the whole axis.
  const extent = state.axis === 'column' ? state.rect.width : state.rect.height;
  const offset =
    state.axis === 'column' ? event.clientX - state.rect.left : event.clientY - state.rect.top;
  const rawAxisPct = extent > 0 ? (offset / extent) * 100 : 0;
  // Cumulative size before the dragged pair; the leading track of the pair is
  // `rawAxisPct − before`, snapped then clamped into the pair's shared span.
  let before = 0;
  for (let i = 0; i < index; i += 1) {
    before += sizes[i] ?? 0;
  }
  const span = (sizes[index] ?? 0) + (sizes[partner] ?? 0);
  const snapped = snap(rawAxisPct - before);
  const leading = clamp(snapped, MIN_REGION_SIZE, span - MIN_REGION_SIZE);
  const next = [...sizes];
  next[index] = leading;
  next[partner] = span - leading;
  writeAxis(state.axis, next);
}

function onDividerPointerUp(event: PointerEvent): void {
  const target = event.target as HTMLElement;
  target.releasePointerCapture?.(event.pointerId);
  dragState.value = null;
}

// Fetch enrolled devices for the preview selector unless injected (tests).
onMounted(() => {
  if (props.devices === undefined) {
    void loadDevices();
  }
});

// --- Device_Preview_Selector + Preview_Panel (Req 6) ----------------------
const DEFAULT_WIDTH = 400;
const DEFAULT_HEIGHT = 240;
const DEFAULT_OPTION_VALUE = 0;

const fetchedDevices = ref<Device[]>([]);
const deviceList = computed<Device[]>(() => props.devices ?? fetchedDevices.value);

async function loadDevices(): Promise<void> {
  try {
    fetchedDevices.value = await listDevices();
  } catch {
    fetchedDevices.value = [];
  }
}

/** The selected device id, or `0` for the Default (400×240 portrait) option. */
const selectedDeviceId = ref<number>(DEFAULT_OPTION_VALUE);

const deviceOptions = computed<{ value: number; label: string }[]>(() => {
  const options: { value: number; label: string }[] = [
    // The generic fallback surface carries no real resolution label — only
    // enrolled devices show their resolution/orientation.
    { value: DEFAULT_OPTION_VALUE, label: 'Generic Device' },
  ];
  for (const device of deviceList.value) {
    options.push({
      value: device.id,
      label: `${device.name} — ${device.resolutionWidth}×${device.resolutionHeight} — ${device.orientation}`,
    });
  }
  return options;
});

/**
 * Preview rectangle dimensions = the previewed device's PHYSICAL resolution
 * (Req 6.1–6.4, 6.7). Resolution describes the actual screen; `orientation` is
 * a separate content-arrangement tag that the render path does NOT use to
 * transpose pixels (see scheduleResolution.ts `assertOrientationMatch`), so the
 * preview shows the real `resolutionWidth × resolutionHeight` as-is.
 */
const previewDimensions = computed<{ width: number; height: number }>(() => {
  if (selectedDeviceId.value === DEFAULT_OPTION_VALUE) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
  const device = deviceList.value.find((d) => d.id === selectedDeviceId.value);
  if (!device) {
    return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
  }
  return { width: device.resolutionWidth, height: device.resolutionHeight };
});

// Scale the rectangle to fit a sensible on-screen box while preserving aspect.
const PREVIEW_MAX = 420;

/** On-screen scale factor applied to the device's pixel dimensions. */
const previewScale = computed(() => {
  const { width, height } = previewDimensions.value;
  return Math.min(PREVIEW_MAX / width, PREVIEW_MAX / height, 1.4);
});

const previewStyle = computed(() => {
  const { width, height } = previewDimensions.value;
  const scale = previewScale.value;
  return {
    width: `${Math.round(width * scale)}px`,
    height: `${Math.round(height * scale)}px`,
    gridTemplateColumns: columnSizes.value.map((p) => `${p}fr`).join(' '),
    gridTemplateRows: rowSizes.value.map((p) => `${p}fr`).join(' '),
  };
});

/**
 * The slot's rendered on-screen size in CSS px (device px × the preview scale).
 * Used to decide how the slot's number + pixel caption should be laid out so
 * they fit the available room.
 */
function slotScreenSize(slot: LayoutTemplate['slots'][number]): { w: number; h: number } {
  const px = slotPixels(slot);
  const scale = previewScale.value;
  return { w: px.w * scale, h: px.h * scale };
}

/** Minimum on-screen height (px) needed to comfortably STACK the two lines. */
const STACK_MIN_HEIGHT = 34;
/** Below this on-screen height we can't fit any caption at all — number only. */
const CAPTION_MIN_HEIGHT = 16;

/**
 * How to lay out a slot's label given the room it has on screen:
 *   - 'stacked' — number above the pixel caption (the default, when tall enough);
 *   - 'inline'  — number and caption on a single line (short slots, e.g. a thin
 *     row), so they don't clip;
 *   - 'number-only' — just the slot number (no pixel caption).
 *
 * The Generic Device is a visual aspect-ratio placeholder with no real
 * resolution, so it never shows a pixel caption — always 'number-only'. For a
 * real device the caption is shown, stacked or inline depending on the room.
 */
function slotLabelLayout(
  slot: LayoutTemplate['slots'][number],
): 'stacked' | 'inline' | 'number-only' {
  if (selectedDeviceId.value === DEFAULT_OPTION_VALUE) {
    return 'number-only';
  }
  const { h } = slotScreenSize(slot);
  if (h >= STACK_MIN_HEIGHT) return 'stacked';
  if (h >= CAPTION_MIN_HEIGHT) return 'inline';
  return 'number-only';
}

/** Slot placement styles mirror the base-preset grid-line geometry. */
function slotStyle(slot: LayoutTemplate['slots'][number]) {
  return {
    gridColumn: `${slot.colStart} / ${slot.colEnd}`,
    gridRow: `${slot.rowStart} / ${slot.rowEnd}`,
  };
}

/**
 * The actual pixel size a slot occupies on the previewed surface: the sum of
 * the column-track percentages the slot spans × the surface width, and likewise
 * for rows × the surface height. Grid lines are 1-based, so a slot spanning
 * `colStart..colEnd` covers 0-indexed tracks `colStart-1 .. colEnd-2`. Computed
 * for the Default surface too (it has a known 400×240 size).
 */
function slotPixels(slot: LayoutTemplate['slots'][number]): { w: number; h: number } {
  const { width, height } = previewDimensions.value;
  const sumTracks = (sizes: number[], startLine: number, endLine: number): number => {
    let pct = 0;
    for (let i = startLine - 1; i < endLine - 1; i += 1) {
      pct += sizes[i] ?? 0;
    }
    return pct;
  };
  const wPct = sumTracks(columnSizes.value, slot.colStart, slot.colEnd);
  const hPct = sumTracks(rowSizes.value, slot.rowStart, slot.rowEnd);
  return {
    w: Math.round((wPct / 100) * width),
    h: Math.round((hPct / 100) * height),
  };
}
</script>

<template>
  <div class="divider-editor" data-testid="divider-editor">
    <!--
      Two-column workspace: the track sliders/inputs on the left and the live
      preview + device selector on the right. Collapses to a single column
      (sliders above preview) below the wide breakpoint.
    -->
    <div class="de-workspace">
      <!-- Left: track editors (one group per multi-track axis — Req 5.1, 5.2). -->
      <div class="de-controls">
        <div v-if="hasAnyDividers" class="de-tracks" data-testid="divider-tracks">
          <!-- Columns axis -->
          <fieldset v-if="hasColumnDividers" class="de-axis" data-testid="axis-column">
            <legend>Columns</legend>
            <div
              ref="columnTrackEl"
              class="de-axis__bar de-axis__bar--column"
              :style="{ gridTemplateColumns: columnBarTemplate }"
            >
              <template v-for="(size, i) in columnSizes" :key="'col-track-' + i">
                <div class="de-track" :data-testid="'column-track-' + i">
                  <span class="de-track__pct">{{ Math.round(size) }}%</span>
                </div>
                <button
                  v-if="i < columnSizes.length - 1"
                  type="button"
                  class="de-handle de-handle--column"
                  :data-testid="'column-divider-' + i"
                  :aria-label="`Column divider ${i + 1}`"
                  @pointerdown="onDividerPointerDown('column', i, $event)"
                  @pointermove="onDividerPointerMove($event)"
                  @pointerup="onDividerPointerUp($event)"
                />
              </template>
            </div>
            <div class="de-inputs">
              <label
                v-for="(size, i) in columnSizes"
                :key="'col-input-' + i"
                class="de-input"
                :class="{ 'de-input--invalid': isInvalid('column', i) }"
              >
                <span class="de-input__label">Col {{ i + 1 }}</span>
                <input
                  type="number"
                  min="10"
                  max="90"
                  :value="Math.round(size)"
                  :data-testid="'column-input-' + i"
                  :aria-invalid="isInvalid('column', i) || undefined"
                  @change="onNumericInput('column', i, ($event.target as HTMLInputElement).value)"
                />
                <span
                  v-if="isInvalid('column', i)"
                  class="de-input__error"
                  :data-testid="'column-error-' + i"
                  role="alert"
                  >Invalid</span
                >
              </label>
            </div>
          </fieldset>

          <!-- Rows axis -->
          <fieldset v-if="hasRowDividers" class="de-axis" data-testid="axis-row">
            <legend>Rows</legend>
            <div
              ref="rowTrackEl"
              class="de-axis__bar de-axis__bar--row"
              :style="{ gridTemplateRows: rowBarTemplate }"
            >
              <template v-for="(size, i) in rowSizes" :key="'row-track-' + i">
                <div class="de-track" :data-testid="'row-track-' + i">
                  <span class="de-track__pct">{{ Math.round(size) }}%</span>
                </div>
                <button
                  v-if="i < rowSizes.length - 1"
                  type="button"
                  class="de-handle de-handle--row"
                  :data-testid="'row-divider-' + i"
                  :aria-label="`Row divider ${i + 1}`"
                  @pointerdown="onDividerPointerDown('row', i, $event)"
                  @pointermove="onDividerPointerMove($event)"
                  @pointerup="onDividerPointerUp($event)"
                />
              </template>
            </div>
            <div class="de-inputs">
              <label
                v-for="(size, i) in rowSizes"
                :key="'row-input-' + i"
                class="de-input"
                :class="{ 'de-input--invalid': isInvalid('row', i) }"
              >
                <span class="de-input__label">Row {{ i + 1 }}</span>
                <input
                  type="number"
                  min="10"
                  max="90"
                  :value="Math.round(size)"
                  :data-testid="'row-input-' + i"
                  :aria-invalid="isInvalid('row', i) || undefined"
                  @change="onNumericInput('row', i, ($event.target as HTMLInputElement).value)"
                />
                <span
                  v-if="isInvalid('row', i)"
                  class="de-input__error"
                  :data-testid="'row-error-' + i"
                  role="alert"
                  >Invalid</span
                >
              </label>
            </div>
          </fieldset>
        </div>

        <!-- `single` preset: no dividers, no inputs (Req 5.2). -->
        <p v-else class="de-single-note" data-testid="single-note">
          This layout has a single region with no adjustable dividers.
        </p>
      </div>

      <!-- Right: live preview with the device selector beneath it (Req 6). -->
      <div class="de-preview">
        <div class="de-preview__stage">
          <div class="de-preview__rect" :style="previewStyle" data-testid="preview-rect">
            <div
              v-for="(slot, i) in template.slots"
              :key="'slot-' + i"
              class="de-preview__slot"
              :style="slotStyle(slot)"
              :data-testid="'preview-slot-' + i"
            >
              <span
                class="de-preview__label"
                :class="`de-preview__label--${slotLabelLayout(slot)}`"
                :data-testid="'preview-slot-label-' + i"
              >
                <span class="de-preview__slot-num">{{ i + 1 }}</span>
                <span
                  v-if="slotLabelLayout(slot) !== 'number-only'"
                  class="de-preview__slot-px"
                  :data-testid="'preview-slot-px-' + i"
                >
                  {{ slotPixels(slot).w }}×{{ slotPixels(slot).h }} px
                </span>
              </span>
            </div>
          </div>
        </div>

        <div class="de-field de-field--device">
          <label for="preview-device">Preview device</label>
          <AppSelect
            v-model="selectedDeviceId"
            :options="deviceOptions"
            data-testid="preview-device-select"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.divider-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

/*
 * Single column by default (mobile): the PREVIEW on top, then the sliders —
 * the DOM order is controls-then-preview, so `order` flips them for the stacked
 * view. On wide screens the layout is two columns with the sliders on the left
 * and the preview on the right (natural DOM order, `order` reset).
 */
.de-workspace {
  display: grid;
  /* `minmax(0, 1fr)` so the track can shrink to the screen instead of growing
     to the widest child (which made the page scroll sideways on phones). */
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-5);
  align-items: start;
}

.de-controls {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  min-width: 0;
  order: 2; /* mobile: sliders below the preview */
}

.de-preview {
  order: 1; /* mobile: preview on top */
}

@media (min-width: 900px) {
  .de-workspace {
    grid-template-columns: minmax(0, 1fr) minmax(0, auto);
  }
  /* Desktop: sliders left, preview right (restore natural order). */
  .de-controls {
    order: 0;
  }
  .de-preview {
    order: 0;
  }
}

.de-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.de-tracks {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.de-axis {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
}

.de-axis__bar {
  display: grid;
  align-items: stretch;
  background: var(--color-surface-alt);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.de-axis__bar--column {
  height: 48px;
}

.de-axis__bar--row {
  width: 100%;
  /* Fixed total height so the proportional track segments live inside a
     constant box; only the segments resize with their percentage, never the
     bar or the handles. */
  height: 200px;
}

.de-track {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-surface);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  /* A very small segment must not spill its label or distort the strip. */
  overflow: hidden;
  min-width: 0;
  min-height: 0;
}

.de-handle {
  background: var(--color-primary);
  border: none;
  padding: 0;
  cursor: col-resize;
  touch-action: none;
}

.de-handle--column {
  width: 8px;
  cursor: col-resize;
}

.de-handle--row {
  height: 8px;
  cursor: row-resize;
}

.de-handle:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 1px;
}

.de-inputs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-top: var(--space-3);
}

.de-input {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

/* Match the app-wide label style (cf. global `.form-group label`). */
.de-input__label {
  font-weight: 500;
  font-size: 0.9rem;
}

/* Match the app-wide text-field style (cf. global `.form-group input`), just
   narrower since these hold a 2-digit percentage. */
.de-input input {
  width: 5rem;
  min-height: var(--touch-min);
  padding: 0.5rem;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 1rem;
}

.de-input--invalid input {
  border-color: var(--color-danger, #c0392b);
}

.de-input__error {
  color: var(--color-danger, #c0392b);
  font-size: var(--font-xs, 0.75rem);
}

.de-single-note {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

/* Preview column: the live rectangle, with the device selector beneath it. */
.de-preview {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

/* The device selector sits under the preview and is sized to its content
   rather than stretching full width. */
.de-field--device {
  max-width: 320px;
}

.de-preview__stage {
  display: flex;
  justify-content: center;
  padding: var(--space-4);
  background: var(--color-surface-alt);
  border-radius: var(--radius-md);
}

.de-preview__rect {
  display: grid;
  gap: 2px;
  background: var(--color-border);
  border: 1px solid var(--color-border);
}

.de-preview__slot {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  background: var(--color-surface);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  overflow: hidden;
}

/*
 * The label adapts to the room the slot has (decided in script from the slot's
 * on-screen size):
 *   - stacked: number above the pixel caption (tall-enough slots);
 *   - inline:  number and caption on one line (short slots — avoids clipping);
 *   - number-only: just the number (slots too short for any caption).
 */
.de-preview__label {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 2px 6px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
}

.de-preview__label--stacked {
  flex-direction: column;
  align-items: center;
}

.de-preview__label--inline {
  flex-direction: row;
  flex-wrap: nowrap;
}

.de-preview__slot-num {
  font-weight: 600;
}

/* The slot's actual pixel size. Muted + smaller so it reads as a caption, and
   clipped (ellipsis) so an extreme slot never spills it. */
.de-preview__slot-px {
  font-size: var(--font-xs, 0.72rem);
  color: var(--color-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}
</style>
