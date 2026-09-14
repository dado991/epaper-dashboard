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
  ApiError,
  type Dashboard,
  type DashboardWidget,
  type Widget,
  type LayoutTemplate,
  type EventQuery,
} from '../api';
import { useEventLog } from '../composables/useEventLog';
import EventLog from '../components/EventLog.vue';

const route = useRoute();
const router = useRouter();
const dashboardId = Number(route.params.id);

// Entity-scoped event log for this dashboard
const eventQuery = ref<EventQuery>({ dashboardId });
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const dashboard = ref<Dashboard | null>(null);
const templates = ref<Record<string, LayoutTemplate>>({});
const slots = ref<(DashboardWidget | null)[]>([]);
const allWidgets = ref<Widget[]>([]);
const error = ref('');
const saved = ref(false);
const loading = ref(true);
const saving = ref(false);
const previewUrl = ref(`/api/dashboards/${dashboardId}/preview.png?t=${Date.now()}`);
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
      getDashboard(dashboardId),
      getLayoutTemplates(),
      listWidgets(),
      getDashboardWidgets(dashboardId),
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
}

async function handleSaveDetails() {
  error.value = '';
  saved.value = false;
  saving.value = true;
  try {
    const result = await updateDashboard(dashboardId, {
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
      const dashWidgets = await getDashboardWidgets(dashboardId);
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
    await assignWidgetToSlot(dashboardId, slotIndex, widgetId);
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
    await removeWidgetFromSlot(dashboardId, slotIndex);
    slots.value[slotIndex] = null;
  } catch {
    error.value = 'Failed to remove widget from slot';
  }
}

async function handlePreview() {
  previewLoading.value = true;
  error.value = '';
  try {
    const result = await refreshDashboard(dashboardId);
    previewUrl.value = `/api/dashboards/${dashboardId}/preview.png?t=${encodeURIComponent(result.renderedAt)}`;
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

onMounted(loadAll);
</script>

<template>
  <div class="container">
    <h1>Edit Dashboard</h1>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <div v-if="error" class="error-msg">{{ error }}</div>

      <!-- Dashboard properties form -->
      <form @submit.prevent="handleSaveDetails" class="details-form">
        <div class="form-row">
          <div class="form-group">
            <label for="dash-name">Name</label>
            <input
              id="dash-name"
              v-model="name"
              type="text"
              required
              data-testid="dashboard-name"
            />
          </div>
          <div class="form-group">
            <label for="dash-layout">Layout</label>
            <select id="dash-layout" v-model="layoutTemplate" data-testid="dashboard-layout">
              <option v-for="(tmpl, key) in templates" :key="key" :value="key">
                {{ tmpl.label }} ({{ tmpl.slotCount }} slots)
              </option>
            </select>
          </div>
        </div>

        <div class="form-row">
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
            <label for="dash-orient">Orientation</label>
            <select id="dash-orient" v-model="orientation" data-testid="dashboard-orientation">
              <option value="landscape">Landscape</option>
              <option value="portrait">Portrait</option>
            </select>
          </div>
          <div class="form-group">
            <label for="dash-cm">Color Mode</label>
            <select id="dash-cm" v-model="colorMode" data-testid="dashboard-color-mode">
              <option value="monochrome">Monochrome</option>
              <option value="color">Color</option>
            </select>
          </div>
        </div>

        <div class="form-row">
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
          </div>
        </div>

        <hr style="margin: 1rem 0" />
        <h3 style="font-size: 0.95rem; margin-bottom: 0.5rem">Box Style</h3>

        <div class="form-row">
          <div class="form-group">
            <label for="dash-border-style">Border Style</label>
            <select
              id="dash-border-style"
              v-model="boxBorderStyle"
              data-testid="dashboard-border-style"
            >
              <option value="none">None</option>
              <option value="solid">Solid</option>
              <option value="dashed">Dashed</option>
              <option value="dotted">Dotted</option>
            </select>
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
            <div style="display: flex; align-items: center; gap: 0.5rem">
              <input
                id="dash-background"
                v-model="boxBackground"
                type="color"
                :disabled="boxBackground === 'transparent'"
                data-testid="dashboard-background"
              />
              <label style="font-size: 0.85rem; display: flex; align-items: center; gap: 0.25rem">
                <input
                  type="checkbox"
                  :checked="boxBackground === 'transparent'"
                  @change="
                    boxBackground = ($event.target as HTMLInputElement).checked
                      ? 'transparent'
                      : '#ffffff'
                  "
                  data-testid="dashboard-background-transparent"
                />
                Transparent
              </label>
            </div>
          </div>
        </div>

        <div class="actions" style="margin-top: 1rem">
          <button type="submit" class="btn" :disabled="saving" data-testid="dashboard-save">
            {{ saving ? 'Saving...' : 'Save Properties' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/dashboards')">
            Cancel
          </button>
          <span v-if="saved" class="success-msg" data-testid="dashboard-saved"
            >Properties saved.</span
          >
        </div>
      </form>

      <hr style="margin: 1.5rem 0" />

      <!-- Slot assignment grid -->
      <h2 style="font-size: 1.1rem; margin-bottom: 0.75rem">Widget Slots</h2>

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
            <select
              :data-testid="`slot-${i - 1}-select`"
              @change="
                (e) => {
                  const val = Number((e.target as HTMLSelectElement).value);
                  if (val > 0) handleAssignWidget(i - 1, val);
                  (e.target as HTMLSelectElement).value = '';
                }
              "
            >
              <option value="">Assign widget...</option>
              <option v-for="w in allWidgets" :key="w.id" :value="w.id">
                {{ w.name }} ({{ w.type }})
              </option>
            </select>
          </div>
        </div>
      </div>

      <hr style="margin: 1.5rem 0" />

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
          <span v-else class="meta-muted">No preview available</span>
        </div>
      </div>

      <hr style="margin: 1.5rem 0" />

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
  margin-bottom: 1rem;
}

.success-msg {
  display: inline-block;
  color: #1a7f37;
  background: #eaf6ec;
  border: 1px solid #b7ddc0;
  border-radius: 4px;
  padding: 0.4rem 0.75rem;
  margin-left: 0.5rem;
  font-size: 0.9rem;
  vertical-align: middle;
}

.form-row {
  display: flex;
  gap: 1rem;
  flex-wrap: wrap;
}

.form-row .form-group {
  flex: 1;
  min-width: 140px;
}

.slot-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 0.75rem;
}

.slot-card {
  border: 1px solid #ddd;
  border-radius: 6px;
  padding: 0.75rem;
  background: #fff;
}

.slot-header {
  font-weight: 600;
  margin-bottom: 0.5rem;
  font-size: 0.85rem;
  color: #555;
}

.slot-assigned {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.slot-widget-name {
  font-weight: 500;
}

.slot-widget-type {
  color: #888;
  font-size: 0.85rem;
}

.slot-empty select {
  width: 100%;
  padding: 0.4rem;
  border: 1px solid #ccc;
  border-radius: 4px;
}

.btn-sm {
  padding: 0.25rem 0.5rem;
  font-size: 0.8rem;
}

.preview-section {
  margin-top: 0.5rem;
}

.preview-image {
  margin-top: 1rem;
  border: 1px solid #ccc;
  border-radius: 6px;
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

.meta-muted {
  color: #999;
  font-size: 0.9rem;
  padding: 1rem;
}

.events-help {
  font-size: 0.9rem;
  color: #666;
  margin-bottom: 0.75rem;
}
</style>
