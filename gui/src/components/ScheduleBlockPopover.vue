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
    ? props.scheduleEntry.startTime ?? '00:00'
    : props.initialStartTime,
);
const endTime = ref(
  props.mode === 'edit' && props.scheduleEntry
    ? props.scheduleEntry.endTime ?? '24:00'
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
      <button
        v-if="mode === 'edit'"
        class="btn btn-danger popover-delete"
        @click="handleDelete"
      >
        Delete
      </button>
    </div>
  </div>
</template>

<style scoped>
.popover {
  position: fixed;
  z-index: 100;
  background: #fff;
  border: 1px solid #d0d0d0;
  border-radius: 8px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
  width: 300px;
  max-width: calc(100vw - 2rem);
}

.popover-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.75rem 1rem 0.5rem;
  border-bottom: 1px solid #f0f0f0;
}

.popover-header h3 {
  font-size: 0.95rem;
  margin: 0;
}

.popover-close {
  background: none;
  border: none;
  font-size: 1.3rem;
  cursor: pointer;
  color: #999;
  padding: 0 0.25rem;
  line-height: 1;
}

.popover-close:hover {
  color: #333;
}

.popover-body {
  padding: 0.75rem 1rem;
}

.popover-field {
  margin-bottom: 0.6rem;
}

.popover-field label {
  display: block;
  font-size: 0.8rem;
  font-weight: 500;
  margin-bottom: 0.2rem;
  color: #555;
}

.popover-field select {
  width: 100%;
  padding: 0.4rem 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 0.9rem;
}

.popover-error {
  color: #c0392b;
  font-size: 0.8rem;
  margin-top: 0.25rem;
  padding: 0.4rem 0.5rem;
  background: #fdf0ef;
  border-radius: 4px;
}

.popover-actions {
  display: flex;
  gap: 0.5rem;
  padding: 0.5rem 1rem 0.75rem;
  border-top: 1px solid #f0f0f0;
}

.popover-delete {
  margin-left: auto;
}
</style>
