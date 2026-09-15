<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import type { Schedule, Dashboard } from '../api';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Total number of 15-minute cells in a day. */
const CELLS = 96;
/** Minutes per cell. */
const CELL_MINUTES = 15;
/** Minimum block size in cells (1 cell = 15 min). */
const MIN_BLOCK_CELLS = 1;

// ─── Props & Emits ──────────────────────────────────────────────────────────

const props = defineProps<{
  schedules: Schedule[];
  dashboards: Dashboard[];
  defaultDashboardId: number | null;
}>();

const emit = defineEmits<{
  create: [startTime: string, endTime: string, event: MouseEvent];
  edit: [scheduleId: number, event: MouseEvent];
  update: [scheduleId: number, startTime: string, endTime: string];
}>();

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Converts a cell index (0–96) to an 'HH:MM' string. */
function cellToTime(cell: number): string {
  const clamped = Math.max(0, Math.min(CELLS, cell));
  const totalMinutes = clamped * CELL_MINUTES;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Converts an 'HH:MM' string to a cell index (0–96). */
function timeToCell(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return (h! * 60 + m!) / CELL_MINUTES;
}

/** Generates a soft, distinct HSL color for a dashboard based on its ID. */
function dashboardColor(dashboardId: number): string {
  const hue = (dashboardId * 137.508) % 360;
  return `hsl(${Math.round(hue)}, 55%, 65%)`;
}

function dashboardColorDark(dashboardId: number): string {
  const hue = (dashboardId * 137.508) % 360;
  return `hsl(${Math.round(hue)}, 55%, 40%)`;
}

/** Lookup dashboard name by ID. */
function dashboardName(id: number): string {
  const d = props.dashboards.find((db) => db.id === id);
  return d?.name ?? `Dashboard #${id}`;
}

function defaultDashboardName(): string {
  if (!props.defaultDashboardId) return 'No default';
  return dashboardName(props.defaultDashboardId);
}

// ─── Hour labels ────────────────────────────────────────────────────────────

const hourLabels = computed(() => {
  const labels: { hour: number; left: string }[] = [];
  for (let h = 0; h <= 24; h += 2) {
    const cell = h * (60 / CELL_MINUTES);
    const pct = (cell / CELLS) * 100;
    labels.push({ hour: h, left: `${pct}%` });
  }
  return labels;
});

// ─── Schedule blocks positioned on the timeline ─────────────────────────────

interface PositionedBlock {
  id: number;
  dashboardId: number;
  name: string;
  startCell: number;
  endCell: number;
  left: string;
  width: string;
  color: string;
  colorDark: string;
}

const blocks = computed<PositionedBlock[]>(() => {
  return props.schedules.map((s) => {
    const startCell = timeToCell(s.startTime ?? '00:00');
    const endCell = timeToCell(s.endTime ?? '24:00');
    // If this block is being dragged, use the drag state for position
    if (drag.value && drag.value.blockId === s.id) {
      const ds = drag.value.currentStartCell;
      const de = drag.value.currentEndCell;
      return {
        id: s.id,
        dashboardId: s.dashboardId,
        name: dashboardName(s.dashboardId),
        startCell: ds,
        endCell: de,
        left: `${(ds / CELLS) * 100}%`,
        width: `${((de - ds) / CELLS) * 100}%`,
        color: dashboardColor(s.dashboardId),
        colorDark: dashboardColorDark(s.dashboardId),
      };
    }
    return {
      id: s.id,
      dashboardId: s.dashboardId,
      name: dashboardName(s.dashboardId),
      startCell,
      endCell,
      left: `${(startCell / CELLS) * 100}%`,
      width: `${((endCell - startCell) / CELLS) * 100}%`,
      color: dashboardColor(s.dashboardId),
      colorDark: dashboardColorDark(s.dashboardId),
    };
  });
});

// ─── Current time indicator ─────────────────────────────────────────────────

const nowPosition = ref<string | null>(null);
let nowTimer: ReturnType<typeof setInterval> | null = null;

function updateNowPosition() {
  const now = new Date();
  const totalMinutes = now.getHours() * 60 + now.getMinutes();
  const pct = (totalMinutes / (24 * 60)) * 100;
  nowPosition.value = `${pct}%`;
}

onMounted(() => {
  updateNowPosition();
  nowTimer = setInterval(updateNowPosition, 60_000);
});

onBeforeUnmount(() => {
  if (nowTimer) clearInterval(nowTimer);
});

// ─── Drag state ─────────────────────────────────────────────────────────────

type DragOperation = 'move' | 'resize-left' | 'resize-right';

interface DragState {
  blockId: number;
  operation: DragOperation;
  /** Original start cell before drag started. */
  originalStartCell: number;
  /** Original end cell before drag started. */
  originalEndCell: number;
  /** Current start cell during drag. */
  currentStartCell: number;
  /** Current end cell during drag. */
  currentEndCell: number;
  /** Pointer X at drag start. */
  startPointerX: number;
  /** Track width at drag start. */
  trackWidth: number;
}

const drag = ref<DragState | null>(null);
const isDragging = ref(false);

/** Size of edge drag handles in pixels. */
const EDGE_HIT_SIZE = 10;

/**
 * Threshold below which a block is considered "narrow" and gets extended
 * resize handles that protrude beyond the block edges for easier grabbing.
 */
const NARROW_BLOCK_THRESHOLD = 30;

/**
 * Given a pointer X relative to a block, determine the drag operation.
 * Left edge: resize-left, right edge: resize-right, middle: move.
 *
 * For narrow blocks (≤ NARROW_BLOCK_THRESHOLD px), the left/right thirds
 * of the block are resize zones so users can still grab edges to resize.
 */
function detectDragOperation(event: PointerEvent, blockEl: HTMLElement): DragOperation {
  const rect = blockEl.getBoundingClientRect();
  const relX = event.clientX - rect.left;
  const blockWidth = rect.width;

  if (blockWidth <= NARROW_BLOCK_THRESHOLD) {
    // For narrow blocks, split into thirds: left = resize-left, right = resize-right, center = move
    const third = blockWidth / 3;
    if (relX <= third) return 'resize-left';
    if (relX >= blockWidth - third) return 'resize-right';
    return 'move';
  }

  if (relX <= EDGE_HIT_SIZE) {
    return 'resize-left';
  }
  if (relX >= blockWidth - EDGE_HIT_SIZE) {
    return 'resize-right';
  }
  return 'move';
}

/**
 * Get the other blocks (excluding the dragged one) for overlap checking.
 */
function getOtherBlocks(blockId: number): { startCell: number; endCell: number }[] {
  return props.schedules
    .filter((s) => s.id !== blockId)
    .map((s) => ({
      startCell: timeToCell(s.startTime ?? '00:00'),
      endCell: timeToCell(s.endTime ?? '24:00'),
    }));
}

/**
 * Clamp a proposed [start, end) range to avoid overlapping with other blocks.
 * Returns the clamped [start, end) range.
 */
function clampToFreeSpace(
  proposedStart: number,
  proposedEnd: number,
  others: { startCell: number; endCell: number }[],
  operation: DragOperation,
): [number, number] {
  let start = Math.max(0, proposedStart);
  let end = Math.min(CELLS, proposedEnd);

  // Ensure minimum size
  if (end - start < MIN_BLOCK_CELLS) {
    if (operation === 'resize-left') {
      start = end - MIN_BLOCK_CELLS;
    } else {
      end = start + MIN_BLOCK_CELLS;
    }
  }

  // Clamp to day bounds
  if (start < 0) {
    start = 0;
    end = Math.max(start + MIN_BLOCK_CELLS, end);
  }
  if (end > CELLS) {
    end = CELLS;
    start = Math.min(end - MIN_BLOCK_CELLS, start);
  }

  // Check overlaps and clamp
  for (const other of others) {
    if (start < other.endCell && end > other.startCell) {
      // Overlap detected — clamp based on operation
      if (operation === 'resize-left') {
        // Clamp start to other's end
        start = Math.max(start, other.endCell);
      } else if (operation === 'resize-right') {
        // Clamp end to other's start
        end = Math.min(end, other.startCell);
      } else {
        // Move: try to place on whichever side is closer
        const duration = end - start;
        const gapBefore = other.startCell - duration;
        const gapAfter = other.endCell;

        // Calculate distance from proposed position to each option
        const distBefore = Math.abs(start - gapBefore);
        const distAfter = Math.abs(start - gapAfter);

        if (distBefore <= distAfter && gapBefore >= 0) {
          start = gapBefore;
          end = start + duration;
        } else if (gapAfter + duration <= CELLS) {
          start = gapAfter;
          end = start + duration;
        } else if (gapBefore >= 0) {
          start = gapBefore;
          end = start + duration;
        }
        // If still overlapping after adjustment, recheck
      }
    }
  }

  // Final overlap re-check after clamping (for move operations)
  for (const other of others) {
    if (start < other.endCell && end > other.startCell) {
      // Still overlapping — revert to snapping against this block
      const duration = end - start;
      if (start < other.startCell) {
        end = other.startCell;
        start = end - duration;
        if (start < 0) start = 0;
      } else {
        start = other.endCell;
        end = start + duration;
        if (end > CELLS) end = CELLS;
      }
    }
  }

  return [Math.round(start), Math.round(end)];
}

/**
 * Snap a fractional cell position to the nearest cell boundary.
 */
function snapToCell(cellFraction: number): number {
  return Math.round(cellFraction);
}

// ─── Pointer event handlers ─────────────────────────────────────────────────

/** Ref to the timeline track element for position calculations. */
const trackRef = ref<HTMLElement | null>(null);

function handleBlockPointerDown(blockId: number, event: PointerEvent) {
  const track = trackRef.value;
  if (!track) return;

  const blockEl = event.currentTarget as HTMLElement;
  const operation = detectDragOperation(event, blockEl);

  // Find the schedule entry
  const schedule = props.schedules.find((s) => s.id === blockId);
  if (!schedule) return;

  const startCell = timeToCell(schedule.startTime ?? '00:00');
  const endCell = timeToCell(schedule.endTime ?? '24:00');
  const trackWidth = track.getBoundingClientRect().width;

  drag.value = {
    blockId,
    operation,
    originalStartCell: startCell,
    originalEndCell: endCell,
    currentStartCell: startCell,
    currentEndCell: endCell,
    startPointerX: event.clientX,
    trackWidth,
  };

  // Capture pointer for smooth tracking
  blockEl.setPointerCapture(event.pointerId);

  // Prevent text selection during drag
  event.preventDefault();
}

function handleBlockPointerMove(event: PointerEvent) {
  if (!drag.value) return;

  const d = drag.value;
  const deltaX = event.clientX - d.startPointerX;
  const deltaCells = (deltaX / d.trackWidth) * CELLS;
  const others = getOtherBlocks(d.blockId);

  let newStart: number;
  let newEnd: number;

  if (d.operation === 'move') {
    const duration = d.originalEndCell - d.originalStartCell;
    newStart = snapToCell(d.originalStartCell + deltaCells);
    newEnd = newStart + duration;
  } else if (d.operation === 'resize-left') {
    newStart = snapToCell(d.originalStartCell + deltaCells);
    newEnd = d.originalEndCell;
  } else {
    // resize-right
    newStart = d.originalStartCell;
    newEnd = snapToCell(d.originalEndCell + deltaCells);
  }

  const [clampedStart, clampedEnd] = clampToFreeSpace(newStart, newEnd, others, d.operation);

  d.currentStartCell = clampedStart;
  d.currentEndCell = clampedEnd;

  // Mark as actively dragging (used to suppress click events)
  if (Math.abs(deltaX) > 3) {
    isDragging.value = true;
  }
}

function handleBlockPointerUp(event: PointerEvent) {
  if (!drag.value) return;

  const d = drag.value;
  const changed =
    d.currentStartCell !== d.originalStartCell || d.currentEndCell !== d.originalEndCell;

  if (changed && isDragging.value) {
    const startTime = cellToTime(d.currentStartCell);
    const endTime = cellToTime(d.currentEndCell);
    emit('update', d.blockId, startTime, endTime);
  }

  // Release pointer capture
  const blockEl = event.currentTarget as HTMLElement;
  if (blockEl.hasPointerCapture?.(event.pointerId)) {
    blockEl.releasePointerCapture(event.pointerId);
  }

  drag.value = null;

  // Delay resetting isDragging so the click handler can check it
  setTimeout(() => {
    isDragging.value = false;
  }, 0);
}

// ─── Click handling (suppressed during drag) ────────────────────────────────

function handleTrackClick(event: MouseEvent) {
  if (isDragging.value) return;

  const track = trackRef.value;
  if (!track) return;

  const rect = track.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const pct = x / rect.width;
  const cellIndex = Math.floor(pct * CELLS);
  if (cellIndex < 0 || cellIndex >= CELLS) return;

  // Check if this cell is occupied by a block
  for (const block of blocks.value) {
    if (cellIndex >= block.startCell && cellIndex < block.endCell) {
      return;
    }
  }

  const startTime = cellToTime(cellIndex);
  const endTime = cellToTime(cellIndex + 1);
  emit('create', startTime, endTime, event);
}

function handleBlockClick(blockId: number, event: MouseEvent) {
  if (isDragging.value) return;
  event.stopPropagation();
  emit('edit', blockId, event);
}

function handleBlockKeydown(blockId: number, event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    emit('edit', blockId, event as unknown as MouseEvent);
    return;
  }

  // Arrow key movement/resize for accessibility
  const schedule = props.schedules.find((s) => s.id === blockId);
  if (!schedule) return;

  const startCell = timeToCell(schedule.startTime ?? '00:00');
  const endCell = timeToCell(schedule.endTime ?? '24:00');
  const others = getOtherBlocks(blockId);
  const duration = endCell - startCell;

  if (event.key === 'ArrowRight' && !event.shiftKey) {
    // Move right by one cell
    event.preventDefault();
    const newStart = startCell + 1;
    const newEnd = newStart + duration;
    const [cs, ce] = clampToFreeSpace(newStart, newEnd, others, 'move');
    if (cs !== startCell || ce !== endCell) {
      emit('update', blockId, cellToTime(cs), cellToTime(ce));
    }
  } else if (event.key === 'ArrowLeft' && !event.shiftKey) {
    // Move left by one cell
    event.preventDefault();
    const newStart = startCell - 1;
    const newEnd = newStart + duration;
    const [cs, ce] = clampToFreeSpace(newStart, newEnd, others, 'move');
    if (cs !== startCell || ce !== endCell) {
      emit('update', blockId, cellToTime(cs), cellToTime(ce));
    }
  } else if (event.key === 'ArrowRight' && event.shiftKey) {
    // Extend right edge
    event.preventDefault();
    const newEnd = endCell + 1;
    const [cs, ce] = clampToFreeSpace(startCell, newEnd, others, 'resize-right');
    if (ce !== endCell) {
      emit('update', blockId, cellToTime(cs), cellToTime(ce));
    }
  } else if (event.key === 'ArrowLeft' && event.shiftKey) {
    // Shrink right edge
    event.preventDefault();
    const newEnd = endCell - 1;
    if (newEnd > startCell) {
      const [cs, ce] = clampToFreeSpace(startCell, newEnd, others, 'resize-right');
      if (ce !== endCell) {
        emit('update', blockId, cellToTime(cs), cellToTime(ce));
      }
    }
  }
}

// ─── Block label visibility ─────────────────────────────────────────────────

function isBlockWide(block: PositionedBlock): boolean {
  return block.endCell - block.startCell >= 4;
}

/** A block is narrow when it spans fewer than 3 cells (< 45 min). */
function isBlockNarrow(block: PositionedBlock): boolean {
  return block.endCell - block.startCell <= 2;
}

function blockTimeLabel(block: PositionedBlock): string {
  return `${cellToTime(block.startCell)} – ${cellToTime(block.endCell)}`;
}

// ─── Color legend ────────────────────────────────────────────────────────────

/** Unique dashboards used in the current schedule entries. */
const legendItems = computed(() => {
  const seen = new Set<number>();
  const items: { id: number; name: string; color: string }[] = [];
  for (const s of props.schedules) {
    if (!seen.has(s.dashboardId)) {
      seen.add(s.dashboardId);
      items.push({
        id: s.dashboardId,
        name: dashboardName(s.dashboardId),
        color: dashboardColor(s.dashboardId),
      });
    }
  }
  return items;
});

// ─── Cursor logic ───────────────────────────────────────────────────────────

function blockCursorClass(block: PositionedBlock): string {
  if (drag.value && drag.value.blockId === block.id) {
    if (drag.value.operation === 'move') return 'cursor-grabbing';
    return 'cursor-col-resize';
  }
  return '';
}
</script>

<template>
  <div class="schedule-timeline" role="region" aria-label="Dashboard schedule timeline">
    <!-- Hour labels row -->
    <div class="timeline-scroll-wrapper">
      <div class="timeline-inner">
        <div class="timeline-hours">
          <span
            v-for="label in hourLabels"
            :key="label.hour"
            class="hour-label"
            :style="{ left: label.left }"
          >
            {{ String(label.hour).padStart(2, '0') }}
          </span>
        </div>

        <!-- Main track -->
        <div ref="trackRef" class="timeline-track" @click="handleTrackClick">
          <!-- Grid lines (every 2 hours) -->
          <div
            v-for="label in hourLabels"
            :key="'grid-' + label.hour"
            class="grid-line"
            :class="{ 'grid-line-major': label.hour % 6 === 0 }"
            :style="{ left: label.left }"
          />

          <!-- Default dashboard background indicator -->
          <div class="default-bg" :title="`Default: ${defaultDashboardName()}`" />

          <!-- Schedule blocks -->
          <div
            v-for="block in blocks"
            :key="block.id"
            class="schedule-block"
            :class="[
              blockCursorClass(block),
              { 'is-dragging': drag && drag.blockId === block.id && isDragging },
              { 'is-narrow': isBlockNarrow(block) },
            ]"
            :style="{
              left: block.left,
              width: block.width,
              backgroundColor: block.color,
              borderColor: block.colorDark,
            }"
            :title="`${block.name}\n${blockTimeLabel(block)}`"
            :aria-label="`Dashboard ${block.name}, ${blockTimeLabel(block)}. Use arrow keys to move, Shift+arrow to resize.`"
            role="button"
            tabindex="0"
            :data-schedule-id="block.id"
            @click="handleBlockClick(block.id, $event)"
            @keydown="handleBlockKeydown(block.id, $event)"
            @pointerdown="handleBlockPointerDown(block.id, $event)"
            @pointermove="handleBlockPointerMove"
            @pointerup="handleBlockPointerUp"
          >
            <!-- Left resize handle -->
            <div class="resize-handle resize-handle-left" />
            <!-- Right resize handle -->
            <div class="resize-handle resize-handle-right" />
            <!-- Block content -->
            <span v-if="isBlockWide(block)" class="block-label">{{ block.name }}</span>
            <span v-if="isBlockWide(block)" class="block-time">{{ blockTimeLabel(block) }}</span>
          </div>

          <!-- Current time indicator -->
          <div
            v-if="nowPosition"
            class="now-indicator"
            :style="{ left: nowPosition }"
            title="Current time"
          />
        </div>
      </div>
    </div>

    <!-- Footer: default label + color legend -->
    <div class="timeline-footer">
      <div class="footer-row">
        <span class="default-label">
          Gaps show: <strong>{{ defaultDashboardName() }}</strong>
        </span>
        <span v-if="nowPosition" class="now-label"> <span class="now-dot" /> Now </span>
      </div>
      <!-- Color legend -->
      <div v-if="legendItems.length > 0" class="color-legend">
        <div v-for="item in legendItems" :key="item.id" class="legend-item">
          <span class="legend-swatch" :style="{ backgroundColor: item.color }" />
          <span class="legend-name">{{ item.name }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.schedule-timeline {
  width: 100%;
  user-select: none;
}

/* ─── Scroll wrapper for narrow viewports ──────────────────────────────── */

.timeline-scroll-wrapper {
  overflow-x: hidden;
}

.timeline-inner {
  min-width: 0;
}

/* ─── Hour labels ──────────────────────────────────────────────────────── */

.timeline-hours {
  position: relative;
  height: 20px;
  margin-bottom: 2px;
}

.hour-label {
  position: absolute;
  transform: translateX(-50%);
  font-size: var(--font-xs);
  color: var(--color-text-muted);
  font-variant-numeric: tabular-nums;
}

/* ─── Main track ───────────────────────────────────────────────────────── */

.timeline-track {
  position: relative;
  height: 64px;
  background: var(--color-surface-alt);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  cursor: pointer;
}

/* ─── Grid lines ───────────────────────────────────────────────────────── */

.grid-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: var(--color-border);
  pointer-events: none;
}

.grid-line-major {
  background: var(--color-text-muted);
}

/* ─── Default background pattern ───────────────────────────────────────── */

.default-bg {
  position: absolute;
  inset: 0;
  background: repeating-linear-gradient(
    -45deg,
    transparent,
    transparent 4px,
    rgba(0, 0, 0, 0.03) 4px,
    rgba(0, 0, 0, 0.03) 8px
  );
  pointer-events: none;
}

/* ─── Schedule blocks ──────────────────────────────────────────────────── */

.schedule-block {
  position: absolute;
  top: 4px;
  bottom: 4px;
  border-radius: 4px;
  border: 1px solid;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  overflow: hidden;
  cursor: grab;
  transition: box-shadow 0.15s ease;
  z-index: 1;
  touch-action: none;
}

.schedule-block:hover {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
  z-index: 2;
}

.schedule-block:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 1px;
  z-index: 3;
}

.schedule-block.is-dragging {
  opacity: 0.85;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
  z-index: 10;
  transition: none;
}

.schedule-block.cursor-grabbing {
  cursor: grabbing;
}

.schedule-block.cursor-col-resize {
  cursor: col-resize;
}

/* ─── Resize handles ───────────────────────────────────────────────────── */

.resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 10px;
  cursor: col-resize;
  z-index: 5;
}

.resize-handle-left {
  left: 0;
  border-radius: 4px 0 0 4px;
}

.resize-handle-right {
  right: 0;
  border-radius: 0 4px 4px 0;
}

.resize-handle:hover {
  background: rgba(255, 255, 255, 0.2);
}

/* Narrow blocks: extend handles outside the block edges so they're grabbable */
.schedule-block.is-narrow {
  overflow: visible;
  cursor: col-resize;
}

.schedule-block.is-narrow .resize-handle {
  width: 14px;
}

.schedule-block.is-narrow .resize-handle-left {
  left: -6px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.08);
}

.schedule-block.is-narrow .resize-handle-right {
  right: -6px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.08);
}

.schedule-block.is-narrow .resize-handle:hover {
  background: rgba(0, 0, 0, 0.18);
}

/* ─── Block content ────────────────────────────────────────────────────── */

.block-label {
  font-size: 0.75rem;
  font-weight: 600;
  color: #fff;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 90%;
  line-height: 1.2;
  pointer-events: none;
}

.block-time {
  font-size: 0.65rem;
  color: rgba(255, 255, 255, 0.85);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
  white-space: nowrap;
  pointer-events: none;
}

/* ─── Current time indicator ───────────────────────────────────────────── */

.now-indicator {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: var(--color-danger);
  z-index: 4;
  pointer-events: none;
}

.now-indicator::before {
  content: '';
  position: absolute;
  top: -3px;
  left: -3px;
  width: 8px;
  height: 8px;
  background: var(--color-danger);
  border-radius: 50%;
}

/* ─── Footer ───────────────────────────────────────────────────────────── */

.timeline-footer {
  margin-top: 6px;
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.footer-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.default-label strong {
  color: var(--color-text);
}

.now-label {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: var(--font-xs);
  color: var(--color-danger);
}

.now-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  background: var(--color-danger);
  border-radius: 50%;
}

/* ─── Color legend ─────────────────────────────────────────────────────── */

.color-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem 1rem;
  margin-top: 0.5rem;
}

.legend-item {
  display: flex;
  align-items: center;
  gap: 0.3rem;
}

.legend-swatch {
  display: inline-block;
  width: 12px;
  height: 12px;
  border-radius: 2px;
  flex-shrink: 0;
}

.legend-name {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}
</style>
