<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getDashboard,
  updateDashboard,
  getLayoutTemplates,
  listLayouts,
  getDashboardWidgets,
  listWidgets,
  assignWidgetToSlot,
  removeWidgetFromSlot,
  cloneDashboard,
  deleteDashboard,
  listDevices,
  dashboardPreviewLiveUrl,
  ApiError,
  type Dashboard,
  type DashboardWidget,
  type Widget,
  type Layout,
  type LayoutTemplate,
  type EventQuery,
  type Device,
  type PreviewDevice,
} from '../api';
import { useEventLog } from '../composables/useEventLog';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import EventLog from '../components/EventLog.vue';
import { AppSegmented, AppSelect, AppSwitch, AppInfoTooltip } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconLandscape, IconPortrait } from '../components/icons';
import { DEVICE_COMPATIBILITY_HINT } from './dashboardFields';

const route = useRoute();
const router = useRouter();
const { confirm } = useConfirmDialog();
const dashboardId = computed(() => Number(route.params.id));

// Entity-scoped event log for this dashboard
const eventQuery = computed<EventQuery>(() => ({ dashboardId: dashboardId.value }));
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const dashboard = ref<Dashboard | null>(null);
const templates = ref<Record<string, LayoutTemplate>>({});
const layouts = ref<Layout[]>([]);
const slots = ref<(DashboardWidget | null)[]>([]);
const allWidgets = ref<Widget[]>([]);
const error = ref('');
const saved = ref(false);
/** Slots removed by the last layout switch to a smaller layout (Req 12.5). */
const removedSlots = ref<number[]>([]);
const loading = ref(true);
const saving = ref(false);
const previewLoading = ref(false);
const previewHidden = ref(false);

// Preview Device_Selector — mirrors the layout editor's pattern: a synthetic
// "Generic Device" (full-color 800×480) default, plus every enrolled device.
// The preview renders on demand against the chosen profile and is never cached,
// so a dashboard can be previewed even when no device is assigned.
const devices = ref<Device[]>([]);
const previewDevice = ref<PreviewDevice>('generic');
// Empty until the admin requests the first preview (the preview endpoint
// renders on demand; there is no passive cached image to show up front).
const previewUrl = ref('');

// Edit form fields
const name = ref('');
const layoutId = ref<number | ''>('');
// Device_Compatibility filter — 'landscape' | 'portrait' | 'both'.
const orientation = ref('both');
const boxBorderStyle = ref('none');
const boxBorderWidth = ref(1);
const boxBorderColor = ref('#000000');
const boxBackground = ref('transparent');
const refreshIntervalMinutes = ref(180);

// Resolve the selected layout → its base preset → the template geometry, so
// the slot grid reflects the layout the dashboard references (Flexible Layouts).
const currentLayout = computed<Layout | undefined>(() =>
  typeof layoutId.value === 'number'
    ? layouts.value.find((l) => l.id === layoutId.value)
    : undefined,
);
const currentTemplate = computed<LayoutTemplate | undefined>(() =>
  currentLayout.value ? templates.value[currentLayout.value.basePresetKey] : undefined,
);
const slotCount = computed(() => currentTemplate.value?.slotCount ?? 0);

// Device_Compatibility — the dashboard's orientation filter. 'landscape' /
// 'portrait' lock it to a matching device; 'both' fits either. (Resolution and
// color now live on the device, so those controls were removed.)
const orientationOptions: SegmentedOption<string>[] = [
  { value: 'landscape', label: 'Landscape', icon: IconLandscape },
  { value: 'portrait', label: 'Portrait', icon: IconPortrait },
  { value: 'both', label: 'Both' },
];

const borderStyleOptions: { value: string; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
  { value: 'dotted', label: 'Dotted' },
];

// Layout_Picker: a single combined list from `listLayouts()` — built-ins first
// (by `builtinKey`), then customs (ascending id); the API returns that order.
// Binds `layoutId` (number). Req 9.8.
const layoutOptions = computed<{ value: number | ''; label: string }[]>(() =>
  layouts.value.map((l) => ({
    value: l.id,
    label: l.builtinKey ? `${l.name} (built-in)` : l.name,
  })),
);

// Slot assignment options: a leading placeholder plus every widget. Widget ids
// keep their number type so the assignment payload stays contract-valid; the
// empty string is the "nothing selected" placeholder sentinel.
const slotOptions = computed<{ value: number | ''; label: string }[]>(() => [
  { value: '', label: 'Assign widget...' },
  ...allWidgets.value.map((w) => ({ value: w.id, label: `${w.name} (${w.type})` })),
]);

// Preview Device_Selector options: a leading synthetic "Generic Device"
// (full-color 800×480) plus every enrolled device labeled with its resolution
// and orientation. The value is 'generic' or the device id.
const previewDeviceOptions = computed<{ value: PreviewDevice; label: string }[]>(() => [
  { value: 'generic', label: 'Generic Device (color 800×480)' },
  ...devices.value.map((d) => ({
    value: d.id,
    label: `${d.name} — ${d.resolutionWidth}×${d.resolutionHeight} — ${d.orientation}`,
  })),
]);

// Per-slot select model. AppSelect needs a bound value; we keep it on the
// placeholder sentinel and assign on change, then reset back to the sentinel.
const slotSelection = ref<Record<number, number | ''>>({});

function onSlotSelect(slotIndex: number, value: number | '') {
  if (typeof value === 'number' && value > 0) {
    handleAssignWidget(slotIndex, value);
  }
  // Reset back to the placeholder so the same widget can be re-picked.
  slotSelection.value[slotIndex] = '';
}

// The Transparent switch flips boxBackground between 'transparent' and an
// opaque hex; the color picker is disabled while transparent (preserves prior
// behavior + payload contract).
const isTransparent = computed<boolean>({
  get: () => boxBackground.value === 'transparent',
  set: (value) => {
    boxBackground.value = value ? 'transparent' : '#ffffff';
  },
});

async function loadAll() {
  try {
    const [dash, tmpls, allLayouts, widgets, dashWidgets, deviceList] = await Promise.all([
      getDashboard(dashboardId.value),
      getLayoutTemplates(),
      listLayouts(),
      listWidgets(),
      getDashboardWidgets(dashboardId.value),
      listDevices().catch(() => [] as Device[]),
    ]);

    dashboard.value = dash;
    templates.value = tmpls;
    layouts.value = allLayouts;
    allWidgets.value = widgets;
    devices.value = deviceList;

    name.value = dash.name;
    layoutId.value = dash.layoutId;
    orientation.value = dash.orientation;
    boxBorderStyle.value = dash.boxBorderStyle;
    boxBorderWidth.value = dash.boxBorderWidth;
    boxBorderColor.value = dash.boxBorderColor;
    boxBackground.value = dash.boxBackground;
    refreshIntervalMinutes.value = dash.refreshIntervalMinutes;

    rebuildSlots(dash.layoutId, dashWidgets);
  } catch {
    error.value = 'Failed to load dashboard';
  } finally {
    loading.value = false;
  }
}

/** Resolves a layout id → its base-preset template geometry. */
function templateForLayout(id: number | ''): LayoutTemplate | undefined {
  if (typeof id !== 'number') return undefined;
  const layout = layouts.value.find((l) => l.id === id);
  return layout ? templates.value[layout.basePresetKey] : undefined;
}

function rebuildSlots(id: number | '', dashWidgets: DashboardWidget[]) {
  const tmpl = templateForLayout(id);
  if (!tmpl) return;
  const arr: (DashboardWidget | null)[] = Array(tmpl.slotCount).fill(null);
  for (const dw of dashWidgets) {
    if (dw.slotIndex < tmpl.slotCount) {
      arr[dw.slotIndex] = dw;
    }
  }
  slots.value = arr;
  // Reset per-slot selection sentinels for the current slot count.
  const selection: Record<number, number | ''> = {};
  for (let i = 0; i < tmpl.slotCount; i++) {
    selection[i] = '';
  }
  slotSelection.value = selection;
}

async function handleSaveDetails() {
  error.value = '';
  saved.value = false;
  saving.value = true;
  try {
    const result = await updateDashboard(dashboardId.value, {
      name: name.value.trim(),
      layoutId: typeof layoutId.value === 'number' ? layoutId.value : undefined,
      orientation: orientation.value,
      boxBorderStyle: boxBorderStyle.value,
      boxBorderWidth: boxBorderWidth.value,
      boxBorderColor: boxBorderColor.value,
      boxBackground: boxBackground.value,
      refreshIntervalMinutes: refreshIntervalMinutes.value,
    });
    // If the layout changed to one with fewer slots, the backend removes the
    // now-out-of-range slot assignments and reports them in `removedSlots`.
    // Surface them to the admin (Req 12.5) and rebuild the slot grid.
    if (result.removedSlots && result.removedSlots.length > 0) {
      removedSlots.value = [...result.removedSlots];
      const dashWidgets = await getDashboardWidgets(dashboardId.value);
      rebuildSlots(layoutId.value, dashWidgets);
    } else {
      removedSlots.value = [];
    }
    saved.value = true;
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to update dashboard (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    saving.value = false;
  }
}

async function handleAssignWidget(slotIndex: number, widgetId: number) {
  error.value = '';
  try {
    await assignWidgetToSlot(dashboardId.value, slotIndex, widgetId);
    const widget = allWidgets.value.find((w) => w.id === widgetId);
    slots.value[slotIndex] = {
      slotIndex,
      widgetId,
      widgetName: widget?.name,
      widgetType: widget?.type,
    };
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to assign widget';
    } else {
      error.value = 'An unexpected error occurred';
    }
  }
}

async function handleRemoveWidget(slotIndex: number) {
  error.value = '';
  try {
    await removeWidgetFromSlot(dashboardId.value, slotIndex);
    slots.value[slotIndex] = null;
  } catch {
    error.value = 'Failed to remove widget from slot';
  }
}

async function handlePreview() {
  previewLoading.value = true;
  error.value = '';
  previewHidden.value = false;
  // Point the <img> at a fresh ephemeral render for the chosen device. The
  // endpoint renders on demand (no device assignment required) and is never
  // cached; the timestamp busts the browser cache so repeated clicks re-render.
  previewUrl.value = dashboardPreviewLiveUrl(dashboardId.value, previewDevice.value, Date.now());
  try {
    // Prefetch so we can surface a backend error (e.g. 409 no layout) inline
    // rather than only via the <img> onerror placeholder.
    const res = await fetch(previewUrl.value, { credentials: 'include' });
    if (!res.ok) {
      previewHidden.value = true;
      let message = `Preview failed (${res.status})`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        /* non-JSON body — keep the generic message */
      }
      error.value = message;
    }
  } catch {
    previewHidden.value = true;
    error.value = 'Preview failed';
  } finally {
    previewLoading.value = false;
  }
}

function onPreviewError() {
  previewHidden.value = true;
}

function getWidgetLabel(dw: DashboardWidget) {
  return dw.widgetName || `Widget #${dw.widgetId}`;
}

async function handleClone() {
  error.value = '';
  try {
    const cloned = await cloneDashboard(dashboardId.value);
    await router.push(`/dashboards/${cloned.id}/edit`);
    window.scrollTo({ top: 0 });
  } catch {
    error.value = 'Failed to clone dashboard';
  }
}

async function handleDelete() {
  const ok = await confirm({
    title: 'Delete Dashboard',
    message: `Delete dashboard "${name.value}"?`,
    confirmLabel: 'Delete',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    await deleteDashboard(dashboardId.value);
    router.push('/dashboards');
  } catch (err) {
    // Default to the generic "could not delete" copy. Only trust the backend's
    // `error` message for client errors (4xx, e.g. the 409 in-use case) — for a
    // genuine 500 the raw "Internal Server Error" text must never reach the
    // modal, so fall back to a friendly generic message.
    let message = 'Could not delete — please try again.';
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      if (err.status < 500 && body?.error) {
        message = body.error;
      }
    }
    await confirm({
      title: 'Cannot delete dashboard',
      message,
      variant: 'warning',
      acknowledgeOnly: true,
      confirmLabel: 'OK',
    });
  }
}

onMounted(loadAll);

// The router reuses this component when navigating between dashboard edit pages
// (e.g. after a clone), so reload when the id changes.
watch(dashboardId, () => {
  // Clear any previous preview — the new dashboard renders on demand.
  previewUrl.value = '';
  previewHidden.value = false;
  previewDevice.value = 'generic';
  loading.value = true;
  loadAll();
});
</script>

<template>
  <div class="container">
    <h1>Edit Dashboard</h1>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <div v-if="error" class="error-msg">{{ error }}</div>

      <!-- Dashboard properties form -->
      <form @submit.prevent="handleSaveDetails" class="details-form">
        <div class="form-grid">
          <div class="form-group form-grid__full">
            <label for="dash-name">Name</label>
            <input
              id="dash-name"
              v-model="name"
              type="text"
              required
              data-testid="dashboard-name"
            />
          </div>
          <div class="form-group form-grid__full">
            <label for="dash-layout">Layout</label>
            <AppSelect v-model="layoutId" :options="layoutOptions" data-testid="dashboard-layout" />
          </div>

          <div class="form-group">
            <label id="dash-orient-label">
              <span class="label-with-info">
                Device Compatibility
                <AppInfoTooltip
                  label="About Device Compatibility"
                  :text="DEVICE_COMPATIBILITY_HINT"
                  data-testid="dashboard-orientation-info"
                />
              </span>
            </label>
            <AppSegmented
              v-model="orientation"
              :options="orientationOptions"
              aria-label="Device Compatibility"
              data-testid="dashboard-orientation"
            />
          </div>

          <div class="form-group">
            <label for="dash-refresh">Refresh Interval (minutes)</label>
            <input
              id="dash-refresh"
              v-model.number="refreshIntervalMinutes"
              type="number"
              min="15"
              max="1440"
              data-testid="dashboard-refresh-interval"
            />
            <p class="help-text" data-testid="dashboard-refresh-interval-hint">
              Applies to scheduled devices only. Lazy devices refresh on their own poll interval and
              ignore this value.
            </p>
          </div>
        </div>

        <hr class="section-divider" />
        <h3 class="section-subheading">Box Style</h3>

        <div class="form-grid">
          <div class="form-group">
            <label for="dash-border-style">Border Style</label>
            <AppSelect
              v-model="boxBorderStyle"
              :options="borderStyleOptions"
              data-testid="dashboard-border-style"
            />
          </div>
          <div class="form-group">
            <label for="dash-border-width">Border Width (px)</label>
            <input
              id="dash-border-width"
              v-model.number="boxBorderWidth"
              type="number"
              min="0"
              max="20"
              data-testid="dashboard-border-width"
            />
          </div>
          <div class="form-group">
            <label for="dash-border-color">Border Color</label>
            <input
              id="dash-border-color"
              v-model="boxBorderColor"
              type="color"
              data-testid="dashboard-border-color"
            />
          </div>
          <div class="form-group">
            <label for="dash-background">Background</label>
            <div class="bg-row">
              <input
                id="dash-background"
                v-model="boxBackground"
                type="color"
                :disabled="isTransparent"
                data-testid="dashboard-background"
              />
              <AppSwitch
                v-model="isTransparent"
                label="Transparent"
                data-testid="dashboard-background-transparent"
              />
            </div>
          </div>
        </div>

        <div class="actions form-actions">
          <button type="submit" class="btn" :disabled="saving" data-testid="dashboard-save">
            {{ saving ? 'Saving...' : 'Save Properties' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/dashboards')">
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-secondary"
            data-testid="dashboard-clone-btn"
            @click="handleClone"
          >
            Clone
          </button>
          <button
            type="button"
            class="btn btn-danger"
            data-testid="dashboard-delete-btn"
            @click="handleDelete"
          >
            Delete
          </button>
          <span v-if="saved" class="success-msg" data-testid="dashboard-saved"
            >Properties saved.</span
          >
        </div>

        <!-- Slots removed by switching to a smaller layout (Req 12.5). -->
        <div v-if="removedSlots.length > 0" class="removed-slots" data-testid="removed-slots">
          Switching layout removed {{ removedSlots.length }} widget assignment{{
            removedSlots.length === 1 ? '' : 's'
          }}
          (slot{{ removedSlots.length === 1 ? '' : 's' }} {{ removedSlots.join(', ') }}).
        </div>
      </form>

      <hr class="section-divider" />

      <!-- Slot assignment grid -->
      <h2 class="slots-heading">Widget Slots</h2>

      <div class="slot-grid" data-testid="slot-grid">
        <div v-for="i in slotCount" :key="i - 1" class="slot-card" :data-testid="`slot-${i - 1}`">
          <div class="slot-header">Slot {{ i }}</div>
          <div v-if="slots[i - 1]" class="slot-assigned">
            <span class="slot-widget-name">{{ getWidgetLabel(slots[i - 1]!) }}</span>
            <span class="slot-widget-type">({{ slots[i - 1]!.widgetType }})</span>
            <button
              class="btn btn-danger btn-sm"
              @click="handleRemoveWidget(i - 1)"
              :data-testid="`slot-${i - 1}-remove`"
            >
              Remove
            </button>
          </div>
          <div v-else class="slot-empty">
            <AppSelect
              :model-value="slotSelection[i - 1] ?? ''"
              :options="slotOptions"
              :data-testid="`slot-${i - 1}-select`"
              @update:model-value="onSlotSelect(i - 1, $event)"
            />
          </div>
        </div>
      </div>

      <hr class="section-divider" />

      <!-- Preview -->
      <div class="preview-section">
        <div class="preview-controls">
          <div class="form-group preview-device-group">
            <label id="preview-device-label">
              <span class="label-with-info">
                Preview on
                <AppInfoTooltip
                  label="About preview device"
                  text="Choose which screen to render the preview for. 'Generic Device' is a full-color 800×480 surface for a quick look; picking a real device shows its exact resolution and color/dithering. Previews are rendered on demand and never affect what devices actually fetch."
                  data-testid="dashboard-preview-device-info"
                />
              </span>
            </label>
            <AppSelect
              v-model="previewDevice"
              :options="previewDeviceOptions"
              data-testid="dashboard-preview-device"
            />
          </div>
          <button
            class="btn"
            @click="handlePreview"
            :disabled="previewLoading"
            data-testid="dashboard-preview-btn"
          >
            {{ previewLoading ? 'Rendering...' : 'Refresh Preview' }}
          </button>
        </div>
        <div class="preview-image" data-testid="dashboard-preview">
          <img
            v-if="previewUrl && !previewHidden"
            :src="previewUrl"
            alt="Dashboard preview"
            class="preview-img"
            @error="onPreviewError"
          />
          <span v-else class="preview-empty">
            {{ previewHidden ? 'No preview available' : 'Click “Refresh Preview” to render.' }}
          </span>
        </div>
      </div>

      <hr class="section-divider" />

      <!-- Recent events for this dashboard -->
      <div class="events-section">
        <EventLog
          :events="events"
          :loading="eventsLoading"
          show-refresh
          title="Recent events"
          subtitle="Trace events scoped to this dashboard."
          empty-text="No events for this dashboard."
          @refresh="reloadEvents"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.details-form {
  margin-bottom: var(--space-4);
}

.help-text {
  margin-top: var(--space-1);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

.success-msg {
  display: inline-block;
  color: var(--color-badge-ok-text);
  background: var(--color-badge-ok-bg);
  border: 1px solid var(--color-success);
  border-radius: var(--radius-sm);
  padding: var(--space-2) var(--space-3);
  margin-left: var(--space-2);
  font-size: var(--font-sm);
  vertical-align: middle;
}

.section-divider {
  margin: var(--space-5) 0;
  border: none;
  border-top: 1px solid var(--color-border);
}

.section-subheading {
  font-size: var(--font-md);
  margin-bottom: var(--space-2);
}

.label-with-info {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.form-actions {
  margin-top: var(--space-4);
}

.removed-slots {
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-warning, #d08700);
  background: var(--color-badge-warn-bg, #fff6e0);
  border-radius: var(--radius-sm);
  font-size: var(--font-sm);
}

.bg-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.slots-heading {
  font-size: var(--font-lg);
  margin-bottom: var(--space-3);
}

.slot-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: var(--space-3);
}

.slot-card {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  background: var(--color-surface);
}

.slot-header {
  font-weight: 600;
  margin-bottom: var(--space-2);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.slot-assigned {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.slot-widget-name {
  font-weight: 500;
}

.slot-widget-type {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

.btn-sm {
  padding: var(--space-1) var(--space-2);
  font-size: var(--font-xs);
}

.preview-section {
  margin-top: var(--space-2);
}

.preview-controls {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.preview-device-group {
  margin-bottom: 0;
  flex: 1 1 20rem;
  min-width: 0;
}

/*
 * Preview surface stays a fixed monochrome/isolated container (design §3): it
 * must not consume theme color tokens for the preview background.
 */
.preview-image {
  margin-top: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  background: #f5f5f5;
  min-height: 80px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-img {
  max-width: 100%;
  height: auto;
  display: block;
}

.preview-empty {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  padding: var(--space-4);
}
</style>
