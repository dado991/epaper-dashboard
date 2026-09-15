<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue';
import type { Schedule, Dashboard } from '../api';

// ─── Props & Emits ──────────────────────────────────────────────────────────

const props = defineProps<{
  mode: 'create' | 'edit';
  /** Pre-filled schedule entry (edit mode). */
  scheduleEntry?: Schedule;
  /** Initial start time (create mode). */
  initialStartTime: string;
  /** Initial end time (create mode). */
  initialEndTime: string;
  /** Compatible dashboards to choose from. */
  dashboards: Dashboard[];
  /** All existing schedule entries (for overlap checking). */
  existingSchedules: Schedule[];
  /** Position near the click target. */
  position: { top: number; left: number };
}>();

const emit = defineEmits<{
  save: [data: { dashboardId: number; startTime: string; endTime: string }];
  delete: [scheduleId: number];
  close: [];
}>();

// ─── Time options ───────────────────────────────────────────────────────────

/** Generate all 15-min time options from 00:00 to 24:00. */
const timeOptions = computed(() => {
  const options: string[] = [];
  for (let h = 0; h < 24; h++) {
    for (const m of ['00', '15', '30', '45']) {
      options.push(`${String(h).padStart(2, '0')}:${m}`);
    }
  }
  options.push('24:00');
  return options;
});

// ─── Form state ─────────────────────────────────────────────────────────────

const startTime = ref(
  props.mode === 'edit' && props.scheduleEntry
    ? (props.scheduleEntry.startTime ?? '00:00')
    : props.initialStartTime,
);
const endTime = ref(
  props.mode === 'edit' && props.scheduleEntry
    ? (props.scheduleEntry.endTime ?? '24:00')
    : props.initialEndTime,
);
const dashboardId = ref<number | ''>(
  props.mode === 'edit' && props.scheduleEntry
    ? props.scheduleEntry.dashboardId
    : props.dashboards.length > 0
      ? props.dashboards[0]!.id
      : '',
);
const submitting = ref(false);

// ─── Overlap validation ─────────────────────────────────────────────────────

/**
 * Checks whether a proposed time range [start, end) overlaps with
 * any existing schedule entries (excluding self in edit mode).
 */
function hasOverlap(start: string, end: string): boolean {
  const excludeId = props.mode === 'edit' ? props.scheduleEntry?.id : undefined;
  for (const entry of props.existingSchedules) {
    if (excludeId !== undefined && entry.id === excludeId) continue;
    const eStart = entry.startTime ?? '00:00';
    const eEnd = entry.endTime ?? '24:00';
    if (start < eEnd && eStart < end) {
      return true;
    }
  }
  return false;
}

const overlapError = computed(() => {
  if (!startTime.value || !endTime.value) return '';
  if (startTime.value >= endTime.value) return 'Start time must be before end time';
  if (hasOverlap(startTime.value, endTime.value)) {
    return 'This time range overlaps with an existing schedule entry';
  }
  return '';
});

const canSubmit = computed(() => {
  return (
    dashboardId.value !== '' &&
    startTime.value !== '' &&
    endTime.value !== '' &&
    startTime.value < endTime.value &&
    !overlapError.value &&
    !submitting.value
  );
});

// ─── Actions ────────────────────────────────────────────────────────────────

function handleSave() {
  if (!canSubmit.value || dashboardId.value === '') return;
  submitting.value = true;
  emit('save', {
    dashboardId: Number(dashboardId.value),
    startTime: startTime.value,
    endTime: endTime.value,
  });
}

function handleDelete() {
  if (props.mode !== 'edit' || !props.scheduleEntry) return;
  emit('delete', props.scheduleEntry.id);
}

function handleClose() {
  emit('close');
}

// ─── Close on click outside / Escape ────────────────────────────────────────

const popoverRef = ref<HTMLElement | null>(null);

function onClickOutside(event: MouseEvent) {
  if (popoverRef.value && !popoverRef.value.contains(event.target as Node)) {
    handleClose();
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    handleClose();
  }
}

onMounted(() => {
  // Delay adding the listener to avoid immediately closing from the same click
  setTimeout(() => {
    document.addEventListener('mousedown', onClickOutside);
  }, 0);
  document.addEventListener('keydown', onKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onClickOutside);
  document.removeEventListener('keydown', onKeydown);
});

// ─── End time options (filtered: must be > startTime) ───────────────────────

const endTimeOptions = computed(() => {
  return timeOptions.value.filter((t) => t > startTime.value);
});

// Auto-adjust endTime if it becomes invalid when startTime changes
watch(startTime, (newStart) => {
  if (endTime.value <= newStart) {
    // Pick the next 15-min slot
    const idx = timeOptions.value.indexOf(newStart);
    if (idx >= 0 && idx + 1 < timeOptions.value.length) {
      endTime.value = timeOptions.value[idx + 1]!;
    }
  }
});
</script>

<template>
  <div
    ref="popoverRef"
    class="popover"
    :style="{ top: position.top + 'px', left: position.left + 'px' }"
    role="dialog"
    :aria-label="mode === 'create' ? 'Add schedule block' : 'Edit schedule block'"
  >
    <div class="popover-header">
      <h3>{{ mode === 'create' ? 'Add Schedule Block' : 'Edit Schedule Block' }}</h3>
      <button class="popover-close" @click="handleClose" aria-label="Close">&times;</button>
    </div>

    <div class="popover-body">
      <!-- Start time -->
      <div class="popover-field">
        <label for="popover-start">Start Time</label>
        <select id="popover-start" v-model="startTime">
          <option v-for="t in timeOptions" :key="'s-' + t" :value="t" :disabled="t === '24:00'">
            {{ t }}
          </option>
        </select>
      </div>

      <!-- End time -->
      <div class="popover-field">
        <label for="popover-end">End Time</label>
        <select id="popover-end" v-model="endTime">
          <option v-for="t in endTimeOptions" :key="'e-' + t" :value="t">
            {{ t }}
          </option>
        </select>
      </div>

      <!-- Dashboard -->
      <div class="popover-field">
        <label for="popover-dashboard">Dashboard</label>
        <select id="popover-dashboard" v-model="dashboardId">
          <option value="" disabled>Select...</option>
          <option v-for="d in dashboards" :key="d.id" :value="d.id">
            {{ d.name }} ({{ d.layoutTemplate }})
          </option>
        </select>
      </div>

      <!-- Overlap error -->
      <div v-if="overlapError" class="popover-error">
        {{ overlapError }}
      </div>
    </div>

    <div class="popover-actions">
      <button class="btn" :disabled="!canSubmit" @click="handleSave">
        {{ submitting ? 'Saving...' : mode === 'create' ? 'Add' : 'Save' }}
      </button>
      <button class="btn btn-secondary" @click="handleClose">Cancel</button>
      <button v-if="mode === 'edit'" class="btn btn-danger popover-delete" @click="handleDelete">
        Delete
      </button>
    </div>
  </div>
</template>

<style scoped>
.popover {
  position: fixed;
  z-index: 100;
  background: var(--color-surface);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
  width: 300px;
  max-width: calc(100vw - 2rem);
}

.popover-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: var(--space-3) var(--space-4) var(--space-2);
  border-bottom: 1px solid var(--color-border);
}

.popover-header h3 {
  font-size: var(--font-md);
  margin: 0;
}

.popover-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: var(--touch-min);
  min-width: var(--touch-min);
  background: none;
  border: none;
  font-size: var(--font-lg);
  cursor: pointer;
  color: var(--color-text-muted);
  padding: 0 var(--space-1);
  line-height: 1;
}

.popover-close:hover {
  color: var(--color-text);
}

.popover-body {
  padding: var(--space-3) var(--space-4);
}

.popover-field {
  margin-bottom: var(--space-3);
}

.popover-field label {
  display: block;
  font-size: var(--font-sm);
  font-weight: 500;
  margin-bottom: var(--space-1);
  color: var(--color-text-muted);
}

.popover-field select {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2) var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  font-size: var(--font-sm);
  color: var(--color-text);
  background: var(--color-surface);
}

.popover-error {
  color: var(--color-danger);
  font-size: var(--font-sm);
  margin-top: var(--space-1);
  padding: var(--space-2);
  background: var(--color-badge-error-bg);
  border-radius: var(--radius-sm);
}

.popover-actions {
  display: flex;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-4) var(--space-3);
  border-top: 1px solid var(--color-border);
}

.popover-delete {
  margin-left: auto;
}
</style>
