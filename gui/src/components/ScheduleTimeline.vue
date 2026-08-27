<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
import type { Schedule, Dashboard } from '../api';

// ─── Constants ──────────────────────────────────────────────────────────────

/** Total number of 15-minute cells in a day. */
const CELLS = 96;
/** Minutes per cell. */
const CELL_MINUTES = 15;

// ─── Props & Emits ──────────────────────────────────────────────────────────

const props = defineProps<{
  schedules: Schedule[];
  dashboards: Dashboard[];
  defaultDashboardId: number | null;
}>();

const emit = defineEmits<{
  create: [startTime: string, endTime: string, event: MouseEvent];
  edit: [scheduleId: number, event: MouseEvent];
}>();

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Converts a cell index (0–95) to an 'HH:MM' string. */
function cellToTime(cell: number): string {
  const totalMinutes = cell * CELL_MINUTES;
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
  // Golden angle distribution for good hue spread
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

/** Hour labels to display (every 2 hours for readability). */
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
    const left = `${(startCell / CELLS) * 100}%`;
    const width = `${((endCell - startCell) / CELLS) * 100}%`;
    return {
      id: s.id,
      dashboardId: s.dashboardId,
      name: dashboardName(s.dashboardId),
      startCell,
      endCell,
      left,
      width,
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

// ─── Click handling ─────────────────────────────────────────────────────────

/** Ref to the timeline track element for position calculations. */
const trackRef = ref<HTMLElement | null>(null);

/**
 * Determines which 15-min cell was clicked, checking if it's empty.
 * If empty, emits 'create' with that cell's time range.
 */
function handleTrackClick(event: MouseEvent) {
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
      // Click was on an existing block — handled by block click handler
      return;
    }
  }

  // Empty cell — emit create
  const startTime = cellToTime(cellIndex);
  const endTime = cellToTime(cellIndex + 1);
  emit('create', startTime, endTime, event);
}

function handleBlockClick(blockId: number, event: MouseEvent) {
  event.stopPropagation();
  emit('edit', blockId, event);
}

function handleBlockKeydown(blockId: number, event: KeyboardEvent) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    // Use a synthetic position for keyboard-triggered edits
    emit('edit', blockId, event as unknown as MouseEvent);
  }
}

// ─── Block label visibility ─────────────────────────────────────────────────

/** Whether a block is wide enough to show its text label. */
function isBlockWide(block: PositionedBlock): boolean {
  return (block.endCell - block.startCell) >= 4; // >= 1 hour
}

function blockTimeLabel(block: PositionedBlock): string {
  return `${cellToTime(block.startCell)} – ${cellToTime(block.endCell)}`;
}
</script>

<template>
  <div
    class="schedule-timeline"
    role="region"
    aria-label="Dashboard schedule timeline"
  >
    <!-- Hour labels row -->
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
    <div
      ref="trackRef"
      class="timeline-track"
      @click="handleTrackClick"
    >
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
        :style="{
          left: block.left,
          width: block.width,
          backgroundColor: block.color,
          borderColor: block.colorDark,
        }"
        :title="`${block.name}\n${blockTimeLabel(block)}`"
        :aria-label="`Dashboard ${block.name}, ${blockTimeLabel(block)}`"
        role="button"
        tabindex="0"
        :data-schedule-id="block.id"
        @click="handleBlockClick(block.id, $event)"
        @keydown="handleBlockKeydown(block.id, $event)"
      >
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

    <!-- Default dashboard label below -->
    <div class="timeline-footer">
      <span class="default-label">
        Gaps show: <strong>{{ defaultDashboardName() }}</strong>
      </span>
    </div>
  </div>
</template>

<style scoped>
.schedule-timeline {
  width: 100%;
  user-select: none;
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
  font-size: 0.7rem;
  color: #888;
  font-variant-numeric: tabular-nums;
}

/* ─── Main track ───────────────────────────────────────────────────────── */

.timeline-track {
  position: relative;
  height: 64px;
  background: #f5f5f5;
  border: 1px solid #d0d0d0;
  border-radius: 6px;
  overflow: hidden;
  cursor: pointer;
}

/* ─── Grid lines ───────────────────────────────────────────────────────── */

.grid-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: #e0e0e0;
  pointer-events: none;
}

.grid-line-major {
  background: #ccc;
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
  cursor: pointer;
  transition: box-shadow 0.15s ease, opacity 0.15s ease;
  z-index: 1;
}

.schedule-block:hover {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
  z-index: 2;
}

.schedule-block:focus-visible {
  outline: 2px solid #333;
  outline-offset: 1px;
  z-index: 3;
}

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
}

.block-time {
  font-size: 0.65rem;
  color: rgba(255, 255, 255, 0.85);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
  white-space: nowrap;
}

/* ─── Current time indicator ───────────────────────────────────────────── */

.now-indicator {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 2px;
  background: #e74c3c;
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
  background: #e74c3c;
  border-radius: 50%;
}

/* ─── Footer ───────────────────────────────────────────────────────────── */

.timeline-footer {
  margin-top: 6px;
  font-size: 0.8rem;
  color: #888;
}

.default-label strong {
  color: #555;
}
</style>
