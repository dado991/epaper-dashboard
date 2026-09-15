<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getDevice,
  listDashboards,
  listDeviceSchedules,
  setDefaultDashboard,
  createDeviceSchedule,
  updateDeviceSchedule,
  deleteDeviceSchedule,
  ApiError,
  type Device,
  type Dashboard,
  type Schedule,
} from '../api';
import ScheduleTimeline from '../components/ScheduleTimeline.vue';
import ScheduleBlockPopover from '../components/ScheduleBlockPopover.vue';
import { AppSelect } from '../components/controls';

const route = useRoute();
const router = useRouter();

const deviceId = Number(route.params.id);

// State
const device = ref<Device | null>(null);
const compatibleDashboards = ref<Dashboard[]>([]);
const schedules = ref<Schedule[]>([]);
const loading = ref(true);
const error = ref('');

// Default dashboard
const selectedDefaultId = ref<number | ''>('');
const savingDefault = ref(false);
const defaultSaveSuccess = ref(false);
const defaultSaveError = ref('');

// Current image preview
const currentImageBust = ref(Date.now());
const currentImageHidden = ref(false);

function refreshCurrentImage() {
  currentImageHidden.value = false;
  currentImageBust.value = Date.now();
}

// Dashboard name lookup
const dashboardNameMap = computed(() => {
  const map = new Map<number, string>();
  for (const d of compatibleDashboards.value) {
    map.set(d.id, d.name);
  }
  return map;
});

function dashboardName(id: number): string {
  return dashboardNameMap.value.get(id) ?? `Dashboard #${id}`;
}

// Default-dashboard options for AppSelect (styled native <select>). The leading
// empty entry is the "unset" sentinel that maps to a null default dashboard on
// save, preserving the previous `number | ''` binding and payload contract.
const defaultDashboardOptions = computed<{ value: number | ''; label: string }[]>(() => [
  { value: '', label: 'Select a dashboard...' },
  ...compatibleDashboards.value.map((d) => ({
    value: d.id,
    label: `${d.name} (${d.layoutTemplate})`,
  })),
]);

onMounted(async () => {
  try {
    const [dev, allDashboards, entries] = await Promise.all([
      getDevice(deviceId),
      listDashboards(),
      listDeviceSchedules(deviceId),
    ]);

    device.value = dev;
    schedules.value = entries;

    compatibleDashboards.value = allDashboards.filter(
      (d) =>
        d.resolutionWidth === dev.resolutionWidth &&
        d.resolutionHeight === dev.resolutionHeight &&
        d.orientation === dev.orientation &&
        d.colorMode === dev.colorMode,
    );

    if (dev.activeDashboardId) {
      selectedDefaultId.value = dev.activeDashboardId;
    }
  } catch {
    error.value = 'Failed to load device data';
  } finally {
    loading.value = false;
  }
});

async function handleSaveDefault() {
  defaultSaveError.value = '';
  defaultSaveSuccess.value = false;
  savingDefault.value = true;

  try {
    const dashId = selectedDefaultId.value === '' ? null : Number(selectedDefaultId.value);
    await setDefaultDashboard(deviceId, dashId);
    if (device.value) {
      device.value = { ...device.value, activeDashboardId: dashId };
    }
    defaultSaveSuccess.value = true;
    setTimeout(() => (defaultSaveSuccess.value = false), 3000);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      defaultSaveError.value = body?.error ?? 'Failed to save default dashboard';
    } else {
      defaultSaveError.value = 'An unexpected error occurred';
    }
  } finally {
    savingDefault.value = false;
  }
}

async function handleDeleteSchedule(schedule: Schedule) {
  try {
    await deleteDeviceSchedule(deviceId, schedule.id);
    schedules.value = schedules.value.filter((s) => s.id !== schedule.id);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to delete schedule entry';
    } else {
      error.value = 'An unexpected error occurred';
    }
  }
}

async function refreshSchedules() {
  try {
    schedules.value = await listDeviceSchedules(deviceId);
  } catch {
    // Silent fail — user can reload
  }
}

// ─── Popover state ──────────────────────────────────────────────────────────

const showPopover = ref(false);
const popoverMode = ref<'create' | 'edit'>('create');
const popoverStartTime = ref('00:00');
const popoverEndTime = ref('00:15');
const popoverPosition = ref({ top: 0, left: 0 });
const editingSchedule = ref<Schedule | undefined>(undefined);

function computePopoverPosition(event?: MouseEvent): { top: number; left: number } {
  if (!event) {
    // Center on screen as fallback
    return { top: window.innerHeight / 3, left: window.innerWidth / 2 - 150 };
  }
  // Position near the click, adjusted to stay in viewport
  let top = event.clientY + 8;
  let left = event.clientX - 150;
  // Keep within viewport
  if (left < 16) left = 16;
  if (left + 316 > window.innerWidth) left = window.innerWidth - 316;
  if (top + 350 > window.innerHeight) top = event.clientY - 350;
  if (top < 16) top = 16;
  return { top, left };
}

function handleTimelineCreate(startTime: string, endTime: string, event?: MouseEvent) {
  popoverMode.value = 'create';
  popoverStartTime.value = startTime;
  popoverEndTime.value = endTime;
  editingSchedule.value = undefined;
  popoverPosition.value = computePopoverPosition(event);
  showPopover.value = true;
}

function handleTimelineEdit(scheduleId: number, event?: MouseEvent) {
  const entry = schedules.value.find((s) => s.id === scheduleId);
  if (!entry) return;
  popoverMode.value = 'edit';
  popoverStartTime.value = entry.startTime ?? '00:00';
  popoverEndTime.value = entry.endTime ?? '24:00';
  editingSchedule.value = entry;
  popoverPosition.value = computePopoverPosition(event);
  showPopover.value = true;
}

function handleTableEdit(entry: Schedule) {
  popoverMode.value = 'edit';
  popoverStartTime.value = entry.startTime ?? '00:00';
  popoverEndTime.value = entry.endTime ?? '24:00';
  editingSchedule.value = entry;
  // Position centered since there's no click event from the button
  popoverPosition.value = { top: window.innerHeight / 3, left: window.innerWidth / 2 - 150 };
  showPopover.value = true;
}

async function handlePopoverSave(data: {
  dashboardId: number;
  startTime: string;
  endTime: string;
}) {
  try {
    if (popoverMode.value === 'create') {
      await createDeviceSchedule(deviceId, data);
    } else if (editingSchedule.value) {
      await updateDeviceSchedule(deviceId, editingSchedule.value.id, data);
    }
    showPopover.value = false;
    await refreshSchedules();
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to save schedule entry';
    } else {
      error.value = 'An unexpected error occurred';
    }
  }
}

async function handlePopoverDelete(scheduleId: number) {
  try {
    await deleteDeviceSchedule(deviceId, scheduleId);
    showPopover.value = false;
    schedules.value = schedules.value.filter((s) => s.id !== scheduleId);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to delete schedule entry';
    } else {
      error.value = 'An unexpected error occurred';
    }
  }
}

function handlePopoverClose() {
  showPopover.value = false;
}

async function handleTimelineUpdate(scheduleId: number, startTime: string, endTime: string) {
  try {
    await updateDeviceSchedule(deviceId, scheduleId, { startTime, endTime });
    await refreshSchedules();
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to update schedule entry';
    } else {
      error.value = 'An unexpected error occurred';
    }
    // Refresh to revert the visual state on error
    await refreshSchedules();
  }
}

function formatTime(time: string | null): string {
  return time ?? '--:--';
}
</script>

<template>
  <div class="container">
    <div class="page-header">
      <button class="btn btn-secondary" @click="router.push(`/devices/${deviceId}/edit`)">
        &larr; Back to Device
      </button>
    </div>

    <h1 v-if="device">Dashboard Schedule &mdash; {{ device.name }}</h1>
    <h1 v-else>Dashboard Schedule</h1>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <div v-if="error" class="error-msg">{{ error }}</div>

      <!-- Currently served image -->
      <div class="section">
        <h2 class="section-title">Currently Served Image</h2>
        <p class="section-help">
          This is the image a device would receive right now based on the current schedule and time.
        </p>
        <div class="current-image-preview" data-testid="current-image-preview">
          <img
            v-if="!currentImageHidden"
            :src="`/api/devices/${deviceId}/current-image?t=${currentImageBust}`"
            alt="Currently served dashboard image"
            class="preview-img"
            @error="currentImageHidden = true"
          />
          <span v-else class="meta-muted"
            >No image available. Assign a dashboard and wait for a render.</span
          >
        </div>
        <button
          type="button"
          class="btn btn-secondary refresh-preview-btn"
          @click="refreshCurrentImage"
          data-testid="refresh-current-image-btn"
        >
          Refresh Preview
        </button>
      </div>

      <!-- Default dashboard selector -->
      <div class="section">
        <h2 class="section-title">Default Dashboard</h2>
        <p class="section-help">
          The fallback dashboard shown when no schedule entry covers the current time.
        </p>
        <div v-if="defaultSaveError" class="error-msg">{{ defaultSaveError }}</div>
        <div v-if="compatibleDashboards.length === 0" class="meta-muted">
          No compatible dashboards found. Create a dashboard with matching resolution, orientation,
          and color mode.
        </div>
        <div v-else class="default-row">
          <AppSelect
            v-model="selectedDefaultId"
            :options="defaultDashboardOptions"
            class="default-select"
            data-testid="default-dashboard-select"
          />
          <button
            type="button"
            class="btn"
            :disabled="
              savingDefault ||
              selectedDefaultId === '' ||
              selectedDefaultId === device?.activeDashboardId
            "
            @click="handleSaveDefault"
            data-testid="save-default-btn"
          >
            {{ savingDefault ? 'Saving...' : 'Save' }}
          </button>
          <span v-if="defaultSaveSuccess" class="success-msg">Default dashboard saved.</span>
        </div>
      </div>

      <!-- Daily Timeline -->
      <div class="section">
        <h2 class="section-title">Daily Timeline</h2>
        <div v-if="compatibleDashboards.length === 0" class="no-dashboards-msg">
          No compatible dashboards found. Create a dashboard with matching resolution, orientation,
          and color mode before setting up a schedule.
        </div>
        <ScheduleTimeline
          v-else
          :schedules="schedules"
          :dashboards="compatibleDashboards"
          :default-dashboard-id="device?.activeDashboardId ?? null"
          data-testid="schedule-timeline"
          @create="handleTimelineCreate"
          @edit="handleTimelineEdit"
          @update="handleTimelineUpdate"
        />
      </div>

      <!-- Schedule entries table -->
      <div class="section">
        <h2 class="section-title">Schedule Entries</h2>
        <div v-if="schedules.length > 0" class="table-wrap">
          <table data-testid="schedule-table">
            <thead>
              <tr>
                <th>Start Time</th>
                <th>End Time</th>
                <th>Dashboard</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="entry in schedules"
                :key="entry.id"
                :data-testid="`schedule-row-${entry.id}`"
              >
                <td>{{ formatTime(entry.startTime) }}</td>
                <td>{{ formatTime(entry.endTime) }}</td>
                <td>{{ dashboardName(entry.dashboardId) }}</td>
                <td class="actions">
                  <button
                    class="btn btn-secondary btn-sm"
                    @click="handleTableEdit(entry)"
                    data-testid="edit-schedule-btn"
                  >
                    Edit
                  </button>
                  <button
                    class="btn btn-danger btn-sm"
                    @click="handleDeleteSchedule(entry)"
                    data-testid="delete-schedule-btn"
                  >
                    Delete
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="meta-muted">
          No schedule entries yet. Click on the timeline above to add time-based dashboard
          assignments.
        </p>
      </div>

      <!-- Usage guide -->
      <div class="guide-box">
        <strong>How scheduling works</strong>
        <p>
          The <em>Currently Served Image</em> at the top shows exactly what this device would
          receive if it fetched right now. Use <em>Refresh Preview</em> after making changes to
          verify the result.
        </p>
        <p>
          The <em>default dashboard</em> is the fallback shown when no schedule entry covers the
          current time. Schedule entries override it during their time windows.
        </p>
        <p>
          Click on the timeline to add a new entry, or use the table to edit and delete existing
          ones.
        </p>
      </div>

      <!-- Schedule block popover -->
      <ScheduleBlockPopover
        v-if="showPopover"
        :mode="popoverMode"
        :schedule-entry="editingSchedule"
        :initial-start-time="popoverStartTime"
        :initial-end-time="popoverEndTime"
        :dashboards="compatibleDashboards"
        :existing-schedules="schedules"
        :position="popoverPosition"
        @save="handlePopoverSave"
        @delete="handlePopoverDelete"
        @close="handlePopoverClose"
      />
    </template>
  </div>
</template>

<style scoped>
.page-header {
  margin-bottom: 1rem;
}

.guide-box {
  background: var(--color-surface-alt);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-4) var(--space-5);
  margin-bottom: var(--space-5);
  font-size: var(--font-sm);
  line-height: 1.5;
}

.guide-box strong {
  display: block;
  margin-bottom: var(--space-1);
  font-size: var(--font-md);
}

.guide-box p {
  margin: var(--space-1) 0;
  color: var(--color-text);
}

.section {
  margin-bottom: var(--space-5);
}

.section-title {
  font-size: var(--font-lg);
  margin-bottom: var(--space-1);
}

.section-help {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  margin-bottom: var(--space-3);
}

.meta-muted {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  font-style: italic;
}

.success-msg {
  color: var(--color-success);
  font-size: var(--font-sm);
}

.refresh-preview-btn {
  margin-top: var(--space-2);
}

.default-row {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  flex-wrap: wrap;
}

.default-select {
  flex: 1;
  min-width: 0;
  max-width: 400px;
}

.dashboard-preview {
  margin-top: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  background: #f5f5f5;
  max-width: 480px;
}

.current-image-preview {
  margin-top: var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  background: #f5f5f5;
  max-width: 480px;
  min-height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-img {
  width: 100%;
  height: auto;
  max-height: 240px;
  object-fit: contain;
  display: block;
}

.btn-sm {
  padding: var(--space-1) var(--space-3);
  font-size: var(--font-xs);
}

.no-dashboards-msg {
  padding: var(--space-5);
  border: 2px dashed var(--color-border);
  border-radius: var(--radius-lg);
  color: var(--color-text-muted);
  text-align: center;
  font-size: var(--font-sm);
  background: var(--color-surface-alt);
}
</style>
