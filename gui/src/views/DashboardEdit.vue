<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getDashboard,
  updateDashboard,
  getLayoutTemplates,
  getDashboardWidgets,
  listWidgets,
  assignWidgetToSlot,
  removeWidgetFromSlot,
  refreshDashboard,
  cloneDashboard,
  deleteDashboard,
  ApiError,
  type Dashboard,
  type DashboardWidget,
  type Widget,
  type LayoutTemplate,
  type EventQuery,
} from '../api';
import { useEventLog } from '../composables/useEventLog';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import EventLog from '../components/EventLog.vue';
import { AppSegmented, AppSelect, AppSwitch } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconLandscape, IconPortrait, IconMoon, IconSun } from '../components/icons';

const route = useRoute();
const router = useRouter();
const { confirm } = useConfirmDialog();
const dashboardId = computed(() => Number(route.params.id));

// Entity-scoped event log for this dashboard
const eventQuery = computed<EventQuery>(() => ({ dashboardId: dashboardId.value }));
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const dashboard = ref<Dashboard | null>(null);
const templates = ref<Record<string, LayoutTemplate>>({});
const slots = ref<(DashboardWidget | null)[]>([]);
const allWidgets = ref<Widget[]>([]);
const error = ref('');
const saved = ref(false);
const loading = ref(true);
const saving = ref(false);
const previewUrl = ref(`/api/dashboards/${dashboardId.value}/preview.png?t=${Date.now()}`);
const previewLoading = ref(false);
const previewHidden = ref(false);

// Edit form fields
const name = ref('');
const layoutTemplate = ref('');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
const colorMode = ref('monochrome');
const boxBorderStyle = ref('none');
const boxBorderWidth = ref(1);
const boxBorderColor = ref('#000000');
const boxBackground = ref('transparent');
const refreshIntervalMinutes = ref(180);

const currentTemplate = computed(() => templates.value[layoutTemplate.value]);
const slotCount = computed(() => currentTemplate.value?.slotCount ?? 0);

// Orientation/color-mode keep their string-enum value contract (design §4).
const orientationOptions: SegmentedOption<string>[] = [
  { value: 'landscape', label: 'Landscape', icon: IconLandscape },
  { value: 'portrait', label: 'Portrait', icon: IconPortrait },
];

const colorModeOptions: SegmentedOption<string>[] = [
  { value: 'monochrome', label: 'Monochrome', icon: IconMoon },
  { value: 'color', label: 'Color', icon: IconSun },
];

const borderStyleOptions: { value: string; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
  { value: 'dotted', label: 'Dotted' },
];

// Layout options built from the loaded templates; the key is the string value
// the backend expects.
const layoutOptions = computed<{ value: string; label: string }[]>(() =>
  Object.entries(templates.value).map(([key, tmpl]) => ({
    value: key,
    label: `${tmpl.label} (${tmpl.slotCount} slots)`,
  })),
);

// Slot assignment options: a leading placeholder plus every widget. Widget ids
// keep their number type so the assignment payload stays contract-valid; the
// empty string is the "nothing selected" placeholder sentinel.
const slotOptions = computed<{ value: number | ''; label: string }[]>(() => [
  { value: '', label: 'Assign widget...' },
  ...allWidgets.value.map((w) => ({ value: w.id, label: `${w.name} (${w.type})` })),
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

// Swap width/height when orientation changes to keep dimensions consistent
watch(orientation, (newVal, oldVal) => {
  if (newVal !== oldVal) {
    const w = resolutionWidth.value;
    const h = resolutionHeight.value;
    const isLandscape = newVal === 'landscape';
    if (isLandscape && h > w) {
      resolutionWidth.value = h;
      resolutionHeight.value = w;
    } else if (!isLandscape && w > h) {
      resolutionWidth.value = h;
      resolutionHeight.value = w;
    }
  }
});

async function loadAll() {
  try {
    const [dash, tmpls, widgets, dashWidgets] = await Promise.all([
      getDashboard(dashboardId.value),
      getLayoutTemplates(),
      listWidgets(),
      getDashboardWidgets(dashboardId.value),
    ]);

    dashboard.value = dash;
    templates.value = tmpls;
    allWidgets.value = widgets;

    name.value = dash.name;
    layoutTemplate.value = dash.layoutTemplate;
    resolutionWidth.value = dash.resolutionWidth;
    resolutionHeight.value = dash.resolutionHeight;
    orientation.value = dash.orientation;
    colorMode.value = dash.colorMode;
    boxBorderStyle.value = dash.boxBorderStyle;
    boxBorderWidth.value = dash.boxBorderWidth;
    boxBorderColor.value = dash.boxBorderColor;
    boxBackground.value = dash.boxBackground;
    refreshIntervalMinutes.value = dash.refreshIntervalMinutes;

    rebuildSlots(dash.layoutTemplate, dashWidgets);
  } catch {
    error.value = 'Failed to load dashboard';
  } finally {
    loading.value = false;
  }
}

function rebuildSlots(templateKey: string, dashWidgets: DashboardWidget[]) {
  const tmpl = templates.value[templateKey];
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
      layoutTemplate: layoutTemplate.value,
      resolutionWidth: resolutionWidth.value,
      resolutionHeight: resolutionHeight.value,
      orientation: orientation.value,
      colorMode: colorMode.value,
      boxBorderStyle: boxBorderStyle.value,
      boxBorderWidth: boxBorderWidth.value,
      boxBorderColor: boxBorderColor.value,
      boxBackground: boxBackground.value,
      refreshIntervalMinutes: refreshIntervalMinutes.value,
    });
    // If layout changed, slots may have been removed
    if (result.removedSlots && result.removedSlots.length > 0) {
      // Reload widgets for slots
      const dashWidgets = await getDashboardWidgets(dashboardId.value);
      rebuildSlots(layoutTemplate.value, dashWidgets);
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
  try {
    const result = await refreshDashboard(dashboardId.value);
    previewUrl.value = `/api/dashboards/${dashboardId.value}/preview.png?t=${encodeURIComponent(result.renderedAt)}`;
    previewHidden.value = false;
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Preview failed (${err.status})`;
    } else {
      error.value = 'Preview failed';
    }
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
  previewUrl.value = `/api/dashboards/${dashboardId.value}/preview.png?t=${Date.now()}`;
  previewHidden.value = false;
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
            <AppSelect
              v-model="layoutTemplate"
              :options="layoutOptions"
              data-testid="dashboard-layout"
            />
          </div>

          <div class="form-group">
            <label for="dash-width">Width</label>
            <input
              id="dash-width"
              v-model.number="resolutionWidth"
              type="number"
              min="1"
              data-testid="dashboard-width"
            />
          </div>
          <div class="form-group">
            <label for="dash-height">Height</label>
            <input
              id="dash-height"
              v-model.number="resolutionHeight"
              type="number"
              min="1"
              data-testid="dashboard-height"
            />
          </div>
          <div class="form-group">
            <label id="dash-orient-label">Orientation</label>
            <AppSegmented
              v-model="orientation"
              :options="orientationOptions"
              aria-label="Orientation"
              data-testid="dashboard-orientation"
            />
          </div>
          <div class="form-group">
            <label id="dash-cm-label">Color Mode</label>
            <AppSegmented
              v-model="colorMode"
              :options="colorModeOptions"
              aria-label="Color Mode"
              data-testid="dashboard-color-mode"
            />
          </div>

          <div class="form-group form-grid__full">
            <label for="dash-refresh">Refresh Interval (minutes)</label>
            <input
              id="dash-refresh"
              v-model.number="refreshIntervalMinutes"
              type="number"
              min="15"
              max="1440"
              data-testid="dashboard-refresh-interval"
            />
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
        <button
          class="btn"
          @click="handlePreview"
          :disabled="previewLoading"
          data-testid="dashboard-preview-btn"
        >
          {{ previewLoading ? 'Rendering...' : 'Refresh Preview' }}
        </button>
        <div class="preview-image" data-testid="dashboard-preview">
          <img
            v-if="!previewHidden"
            :src="previewUrl"
            alt="Dashboard preview"
            class="preview-img"
            @error="onPreviewError"
          />
          <span v-else class="preview-empty">No preview available</span>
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

.form-actions {
  margin-top: var(--space-4);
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
