<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getDevice,
  listDashboards,
  listLayouts,
  listDevicePages,
  createDevicePage,
  setPageDefault,
  deleteDevicePage,
  createPageSchedule,
  updatePageSchedule,
  deletePageSchedule,
  isDashboardCompatible,
  ApiError,
  type Device,
  type Dashboard,
  type Layout,
  type DevicePage,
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
const layouts = ref<Layout[]>([]);

// Map a dashboard's `layoutId` → the layout's display name (Flexible Layouts).
function layoutName(id: number): string {
  return layouts.value.find((l) => l.id === id)?.name ?? `Layout #${id}`;
}
const pages = ref<DevicePage[]>([]);
const loading = ref(true);
const error = ref('');

// Per-page transient UI state keyed by pageOrder.
const savingDefault = ref<Record<number, boolean>>({});
const defaultSaveError = ref<Record<number, string>>({});
const defaultSaveSuccess = ref<Record<number, boolean>>({});
// The currently selected default dashboard in each page's selector.
const selectedDefaultId = ref<Record<number, number | ''>>({});

// Add-page controls
const addingPage = ref(false);
const addPageDashboardId = ref<number | ''>('');
const addPageError = ref('');

// Current image preview cache-bust + hidden flag, keyed by pageOrder.
const currentImageBust = ref<Record<number, number>>({});
const currentImageHidden = ref<Record<number, boolean>>({});

function imageBust(pageOrder: number): number {
  return currentImageBust.value[pageOrder] ?? initialBust;
}

const initialBust = Date.now();

function refreshCurrentImage(pageOrder: number) {
  currentImageHidden.value[pageOrder] = false;
  currentImageBust.value[pageOrder] = Date.now();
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

// Default-dashboard options for AppSelect (styled native <select>). Unlike the
// old device-level default, a page default is NOT nullable, so there is no
// "unset" sentinel: a page always has a default dashboard.
const dashboardOptions = computed<{ value: number | ''; label: string }[]>(() => [
  { value: '', label: 'Select a dashboard...' },
  ...compatibleDashboards.value.map((d) => ({
    value: d.id,
    label: `${d.name} (${layoutName(d.layoutId)})`,
  })),
]);

async function loadPages() {
  pages.value = await listDevicePages(deviceId);
  // Seed per-page selector defaults from the loaded pages.
  const sel: Record<number, number | ''> = {};
  for (const page of pages.value) {
    sel[page.pageOrder] = page.defaultDashboardId;
  }
  selectedDefaultId.value = sel;
}

onMounted(async () => {
  try {
    const [dev, allDashboards, allLayouts] = await Promise.all([
      getDevice(deviceId),
      listDashboards(),
      listLayouts(),
    ]);

    device.value = dev;
    layouts.value = allLayouts;
    // Orientation-only compatibility match (Req 1.6).
    compatibleDashboards.value = allDashboards.filter((d) =>
      isDashboardCompatible(d.orientation, dev.orientation),
    );

    await loadPages();
  } catch {
    error.value = 'Failed to load device data';
  } finally {
    loading.value = false;
  }
});

function apiErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: string };
    return body?.error ?? fallback;
  }
  return 'An unexpected error occurred';
}

// ─── Page default dashboard ──────────────────────────────────────────────────

async function handleSaveDefault(page: DevicePage) {
  const order = page.pageOrder;
  defaultSaveError.value[order] = '';
  defaultSaveSuccess.value[order] = false;
  const selected = selectedDefaultId.value[order];
  if (selected === '' || selected === undefined) return;
  savingDefault.value[order] = true;

  try {
    const updated = await setPageDefault(deviceId, order, Number(selected));
    // Reflect the new default locally without a full reload.
    const idx = pages.value.findIndex((p) => p.pageOrder === order);
    if (idx !== -1) {
      pages.value[idx] = { ...pages.value[idx]!, defaultDashboardId: updated.defaultDashboardId };
    }
    defaultSaveSuccess.value[order] = true;
    setTimeout(() => (defaultSaveSuccess.value[order] = false), 3000);
  } catch (err) {
    defaultSaveError.value[order] = apiErrorMessage(err, 'Failed to save default dashboard');
  } finally {
    savingDefault.value[order] = false;
  }
}

// ─── Add / delete pages ──────────────────────────────────────────────────────

async function handleAddPage() {
  addPageError.value = '';
  if (addPageDashboardId.value === '') return;
  addingPage.value = true;
  try {
    await createDevicePage(deviceId, Number(addPageDashboardId.value));
    addPageDashboardId.value = '';
    await loadPages();
  } catch (err) {
    addPageError.value = apiErrorMessage(err, 'Failed to add page');
  } finally {
    addingPage.value = false;
  }
}

async function handleDeletePage(page: DevicePage) {
  // The backend blocks deleting the last remaining page (409); guard in the UI
  // too so the control is only offered when more than one page exists.
  if (pages.value.length <= 1) return;
  try {
    await deleteDevicePage(deviceId, page.pageOrder);
    await loadPages();
  } catch (err) {
    error.value = apiErrorMessage(err, 'Failed to delete page');
  }
}

// ─── Per-page schedule CRUD ──────────────────────────────────────────────────

async function refreshPage(pageOrder: number) {
  try {
    const fresh = await listDevicePages(deviceId);
    pages.value = fresh;
  } catch {
    // Silent fail — user can reload. pageOrder referenced to keep signature
    // meaningful for callers.
    void pageOrder;
  }
}

// ─── Popover state (shared across pages) ─────────────────────────────────────

const showPopover = ref(false);
const popoverMode = ref<'create' | 'edit'>('create');
const popoverStartTime = ref('00:00');
const popoverEndTime = ref('00:15');
const popoverPosition = ref({ top: 0, left: 0 });
const editingSchedule = ref<Schedule | undefined>(undefined);
// The page the popover is currently acting on.
const popoverPageOrder = ref(0);

function schedulesFor(pageOrder: number): Schedule[] {
  return pages.value.find((p) => p.pageOrder === pageOrder)?.schedules ?? [];
}

function defaultDashboardIdFor(pageOrder: number): number | null {
  return pages.value.find((p) => p.pageOrder === pageOrder)?.defaultDashboardId ?? null;
}

function computePopoverPosition(event?: MouseEvent): { top: number; left: number } {
  if (!event) {
    return { top: window.innerHeight / 3, left: window.innerWidth / 2 - 150 };
  }
  let top = event.clientY + 8;
  let left = event.clientX - 150;
  if (left < 16) left = 16;
  if (left + 316 > window.innerWidth) left = window.innerWidth - 316;
  if (top + 350 > window.innerHeight) top = event.clientY - 350;
  if (top < 16) top = 16;
  return { top, left };
}

function handleTimelineCreate(
  pageOrder: number,
  startTime: string,
  endTime: string,
  event?: MouseEvent,
) {
  popoverPageOrder.value = pageOrder;
  popoverMode.value = 'create';
  popoverStartTime.value = startTime;
  popoverEndTime.value = endTime;
  editingSchedule.value = undefined;
  popoverPosition.value = computePopoverPosition(event);
  showPopover.value = true;
}

function handleTimelineEdit(pageOrder: number, scheduleId: number, event?: MouseEvent) {
  const entry = schedulesFor(pageOrder).find((s) => s.id === scheduleId);
  if (!entry) return;
  popoverPageOrder.value = pageOrder;
  popoverMode.value = 'edit';
  popoverStartTime.value = entry.startTime ?? '00:00';
  popoverEndTime.value = entry.endTime ?? '24:00';
  editingSchedule.value = entry;
  popoverPosition.value = computePopoverPosition(event);
  showPopover.value = true;
}

function handleTableEdit(pageOrder: number, entry: Schedule) {
  popoverPageOrder.value = pageOrder;
  popoverMode.value = 'edit';
  popoverStartTime.value = entry.startTime ?? '00:00';
  popoverEndTime.value = entry.endTime ?? '24:00';
  editingSchedule.value = entry;
  popoverPosition.value = { top: window.innerHeight / 3, left: window.innerWidth / 2 - 150 };
  showPopover.value = true;
}

async function handlePopoverSave(data: {
  dashboardId: number;
  startTime: string;
  endTime: string;
}) {
  const order = popoverPageOrder.value;
  try {
    if (popoverMode.value === 'create') {
      await createPageSchedule(deviceId, order, data);
    } else if (editingSchedule.value) {
      await updatePageSchedule(deviceId, order, editingSchedule.value.id, data);
    }
    showPopover.value = false;
    await refreshPage(order);
  } catch (err) {
    error.value = apiErrorMessage(err, 'Failed to save schedule entry');
  }
}

async function handlePopoverDelete(scheduleId: number) {
  const order = popoverPageOrder.value;
  try {
    await deletePageSchedule(deviceId, order, scheduleId);
    showPopover.value = false;
    await refreshPage(order);
  } catch (err) {
    error.value = apiErrorMessage(err, 'Failed to delete schedule entry');
  }
}

async function handleDeleteSchedule(pageOrder: number, schedule: Schedule) {
  try {
    await deletePageSchedule(deviceId, pageOrder, schedule.id);
    await refreshPage(pageOrder);
  } catch (err) {
    error.value = apiErrorMessage(err, 'Failed to delete schedule entry');
  }
}

function handlePopoverClose() {
  showPopover.value = false;
}

async function handleTimelineUpdate(
  pageOrder: number,
  scheduleId: number,
  startTime: string,
  endTime: string,
) {
  try {
    await updatePageSchedule(deviceId, pageOrder, scheduleId, { startTime, endTime });
    await refreshPage(pageOrder);
  } catch (err) {
    error.value = apiErrorMessage(err, 'Failed to update schedule entry');
    // Refresh to revert the visual state on error.
    await refreshPage(pageOrder);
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

    <h1 v-if="device">Pages &amp; Schedule &mdash; {{ device.name }}</h1>
    <h1 v-else>Pages &amp; Schedule</h1>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div v-if="compatibleDashboards.length === 0" class="no-dashboards-msg">
        No compatible dashboards found. Create a dashboard with a matching orientation before
        setting up pages and schedules.
      </div>

      <!-- Pages -->
      <div
        v-for="page in pages"
        :key="page.id"
        class="page-card"
        :data-testid="`page-card-${page.pageOrder}`"
      >
        <div class="page-card-header">
          <h2 class="page-title">Page {{ page.pageOrder }}</h2>
          <button
            v-if="pages.length > 1"
            type="button"
            class="btn btn-danger btn-sm"
            @click="handleDeletePage(page)"
            :data-testid="`delete-page-${page.pageOrder}`"
          >
            Delete Page
          </button>
        </div>

        <!-- Currently served image for this page -->
        <div class="section">
          <h3 class="section-title">Currently Served Image</h3>
          <p class="section-help">
            The image a device would receive right now for this page, based on the current schedule
            and time.
          </p>
          <div
            class="current-image-preview"
            :data-testid="`current-image-preview-${page.pageOrder}`"
          >
            <img
              v-if="!currentImageHidden[page.pageOrder]"
              :src="`/api/devices/${deviceId}/current-image?page=${page.pageOrder}&t=${imageBust(page.pageOrder)}`"
              alt="Currently served dashboard image"
              class="preview-img"
              @error="currentImageHidden[page.pageOrder] = true"
            />
            <span v-else class="meta-muted"
              >No image available. Set a default dashboard and wait for a render.</span
            >
          </div>
          <button
            type="button"
            class="btn btn-secondary refresh-preview-btn"
            @click="refreshCurrentImage(page.pageOrder)"
            :data-testid="`refresh-current-image-btn-${page.pageOrder}`"
          >
            Refresh Preview
          </button>
        </div>

        <!-- Page default dashboard -->
        <div class="section">
          <h3 class="section-title">Default Dashboard</h3>
          <p class="section-help">
            The fallback dashboard shown for this page when no schedule entry covers the current
            time.
          </p>
          <div v-if="defaultSaveError[page.pageOrder]" class="error-msg">
            {{ defaultSaveError[page.pageOrder] }}
          </div>
          <div class="default-row">
            <AppSelect
              v-model="selectedDefaultId[page.pageOrder]"
              :options="dashboardOptions"
              class="default-select"
              :data-testid="`default-dashboard-select-${page.pageOrder}`"
            />
            <button
              type="button"
              class="btn"
              :disabled="
                savingDefault[page.pageOrder] ||
                selectedDefaultId[page.pageOrder] === '' ||
                selectedDefaultId[page.pageOrder] === page.defaultDashboardId
              "
              @click="handleSaveDefault(page)"
              :data-testid="`save-default-btn-${page.pageOrder}`"
            >
              {{ savingDefault[page.pageOrder] ? 'Saving...' : 'Save' }}
            </button>
            <span v-if="defaultSaveSuccess[page.pageOrder]" class="success-msg">
              Default dashboard saved.
            </span>
          </div>
        </div>

        <!-- Daily timeline -->
        <div class="section">
          <h3 class="section-title">Daily Timeline</h3>
          <ScheduleTimeline
            :schedules="page.schedules"
            :dashboards="compatibleDashboards"
            :default-dashboard-id="page.defaultDashboardId"
            :data-testid="`schedule-timeline-${page.pageOrder}`"
            @create="(s, e, ev) => handleTimelineCreate(page.pageOrder, s, e, ev)"
            @edit="(id, ev) => handleTimelineEdit(page.pageOrder, id, ev)"
            @update="(id, s, e) => handleTimelineUpdate(page.pageOrder, id, s, e)"
          />
        </div>

        <!-- Schedule entries table -->
        <div class="section">
          <h3 class="section-title">Schedule Entries</h3>
          <div v-if="page.schedules.length > 0" class="table-wrap">
            <table :data-testid="`schedule-table-${page.pageOrder}`">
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
                  v-for="entry in page.schedules"
                  :key="entry.id"
                  :data-testid="`schedule-row-${entry.id}`"
                >
                  <td>{{ formatTime(entry.startTime) }}</td>
                  <td>{{ formatTime(entry.endTime) }}</td>
                  <td>{{ dashboardName(entry.dashboardId) }}</td>
                  <td class="actions">
                    <button
                      class="btn btn-secondary btn-sm"
                      @click="handleTableEdit(page.pageOrder, entry)"
                      data-testid="edit-schedule-btn"
                    >
                      Edit
                    </button>
                    <button
                      class="btn btn-danger btn-sm"
                      @click="handleDeleteSchedule(page.pageOrder, entry)"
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
            assignments for this page.
          </p>
        </div>
      </div>

      <!-- Add a page -->
      <div class="section add-page-section">
        <h2 class="section-title">Add a Page</h2>
        <p class="section-help">
          Pages are served by order via the device image endpoint (<code>?page=&lt;n&gt;</code>).
          Choose the default dashboard for the new page.
        </p>
        <div v-if="addPageError" class="error-msg">{{ addPageError }}</div>
        <div v-if="compatibleDashboards.length === 0" class="meta-muted">
          No compatible dashboards available to add a page.
        </div>
        <div v-else class="default-row">
          <AppSelect
            v-model="addPageDashboardId"
            :options="dashboardOptions"
            class="default-select"
            data-testid="add-page-dashboard-select"
          />
          <button
            type="button"
            class="btn"
            :disabled="addingPage || addPageDashboardId === ''"
            @click="handleAddPage"
            data-testid="add-page-btn"
          >
            {{ addingPage ? 'Adding...' : 'Add Page' }}
          </button>
        </div>
      </div>

      <!-- Usage guide -->
      <div class="guide-box">
        <strong>How pages and scheduling work</strong>
        <p>
          A device owns one or more ordered <em>pages</em>. The device fetches a specific page via
          <code>?page=&lt;n&gt;</code> (page 0 is the default). Each page has its own default
          dashboard and its own schedule.
        </p>
        <p>
          A page's <em>default dashboard</em> is the fallback shown when no schedule entry covers
          the current time. Schedule entries override it during their time windows.
        </p>
        <p>
          Click on a page's timeline to add a new entry, or use its table to edit and delete
          existing ones. The last remaining page cannot be deleted.
        </p>
      </div>

      <!-- Schedule block popover (shared) -->
      <ScheduleBlockPopover
        v-if="showPopover"
        :mode="popoverMode"
        :schedule-entry="editingSchedule"
        :initial-start-time="popoverStartTime"
        :initial-end-time="popoverEndTime"
        :dashboards="compatibleDashboards"
        :existing-schedules="schedulesFor(popoverPageOrder)"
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

.page-card {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-4) var(--space-5);
  margin-bottom: var(--space-5);
  background: var(--color-surface);
}

.page-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  flex-wrap: wrap;
}

.page-title {
  font-size: var(--font-xl);
  margin: 0;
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

.add-page-section {
  border: 2px dashed var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-4) var(--space-5);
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
  margin-bottom: var(--space-5);
}
</style>
