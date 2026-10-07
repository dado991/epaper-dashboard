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
import { SNAP_STEP, MIN_REGION_SIZE, snap, clamp, proposeDefaultName } from './dividerMath';
import { listDevices, type Device, type DividerPercentages, type LayoutTemplate } from '../api';

const props = withDefaults(
  defineProps<{
    /** Live divider percentages (v-model). */
    modelValue: DividerPercentages;
    /** The chosen base preset key (one of the seven). */
    basePresetKey: string;
    /** The base preset geometry (columns/rows/slots) — structure, not sizing. */
    template: LayoutTemplate;
    /** Editor mode: `create` proposes a default name; `edit` leaves name alone. */
    mode?: 'create' | 'edit';
    /** The current layout name (v-model:name). */
    name?: string;
    /** Human label of the base preset, used to seed the default name. */
    baseLabel?: string;
    /** Existing layout names, so a proposed default stays distinct (Req 5.9). */
    existingNames?: string[];
    /**
     * Optional injected device list (primarily for tests). When omitted the
     * editor fetches enrolled devices via `listDevices()`.
     */
    devices?: Device[];
  }>(),
  {
    mode: 'edit',
    name: '',
    baseLabel: '',
    existingNames: () => [],
    devices: undefined,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: DividerPercentages];
  'update:name': [value: string];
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

// --- Default name proposal on create (Req 5.9) ----------------------------
onMounted(() => {
  if (props.mode === 'create' && (props.name ?? '').trim() === '') {
    const label = props.baseLabel?.trim() || props.template.label || 'Layout';
    emit('update:name', proposeDefaultName(label, props.existingNames ?? []));
  }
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
    { value: DEFAULT_OPTION_VALUE, label: 'Default (400×240 portrait)' },
  ];
  for (const device of deviceList.value) {
    options.push({
      value: device.id,
      label: `${device.name} — ${device.resolutionWidth}×${device.resolutionHeight} — ${device.orientation}`,
    });
  }
  return options;
});

/** Preview rectangle dimensions derived from the selected device (Req 6.1–6.4, 6.7). */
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
const previewStyle = computed(() => {
  const { width, height } = previewDimensions.value;
  const scale = Math.min(PREVIEW_MAX / width, PREVIEW_MAX / height, 1.4);
  return {
    width: `${Math.round(width * scale)}px`,
    height: `${Math.round(height * scale)}px`,
    gridTemplateColumns: columnSizes.value.map((p) => `${p}fr`).join(' '),
    gridTemplateRows: rowSizes.value.map((p) => `${p}fr`).join(' '),
  };
});

/** Slot placement styles mirror the base-preset grid-line geometry. */
function slotStyle(slot: LayoutTemplate['slots'][number]) {
  return {
    gridColumn: `${slot.colStart} / ${slot.colEnd}`,
    gridRow: `${slot.rowStart} / ${slot.rowEnd}`,
  };
}
</script>

<template>
  <div class="divider-editor" data-testid="divider-editor">
    <!-- Name field: proposed on create, editable before save (Req 5.9). -->
    <div class="de-field de-field--name">
      <label for="layout-name">Name</label>
      <input
        id="layout-name"
        type="text"
        :value="name"
        data-testid="layout-name"
        @input="emit('update:name', ($event.target as HTMLInputElement).value)"
      />
    </div>

    <!-- Track editors: one group per multi-track axis (Req 5.1, 5.2). -->
    <div v-if="hasAnyDividers" class="de-tracks" data-testid="divider-tracks">
      <!-- Columns axis -->
      <fieldset v-if="hasColumnDividers" class="de-axis" data-testid="axis-column">
        <legend>Columns</legend>
        <div
          ref="columnTrackEl"
          class="de-axis__bar de-axis__bar--column"
          :style="{ gridTemplateColumns: columnSizes.map((p) => p + 'fr').join(' ') }"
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
          :style="{ gridTemplateRows: rowSizes.map((p) => p + 'fr').join(' ') }"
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

    <!-- Device_Preview_Selector + Preview_Panel (Req 6). -->
    <div class="de-preview">
      <div class="de-field de-field--device">
        <label for="preview-device">Preview device</label>
        <AppSelect
          v-model="selectedDeviceId"
          :options="deviceOptions"
          data-testid="preview-device-select"
        />
      </div>

      <div class="de-preview__stage">
        <div class="de-preview__rect" :style="previewStyle" data-testid="preview-rect">
          <div
            v-for="(slot, i) in template.slots"
            :key="'slot-' + i"
            class="de-preview__slot"
            :style="slotStyle(slot)"
            :data-testid="'preview-slot-' + i"
          >
            {{ i + 1 }}
          </div>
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
  grid-auto-flow: column;
  height: 48px;
}

.de-axis__bar--row {
  grid-auto-flow: row;
  width: 100%;
  min-height: 160px;
}

.de-track {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-surface);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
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
  font-size: var(--font-sm);
}

.de-input input {
  width: 5rem;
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
  background: var(--color-surface);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}
</style>
