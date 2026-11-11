<script setup lang="ts">
import { ref, computed, onMounted, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getDevice,
  updateDevice,
  regenerateDeviceToken,
  listDashboards,
  listLayouts,
  listDevicePages,
  setPageDefault,
  resolveImageBaseUrl,
  isDashboardCompatible,
  ApiError,
  type Dashboard,
  type Layout,
  type EventQuery,
} from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import { useEventLog } from '../composables/useEventLog';
import EventLog from '../components/EventLog.vue';
import { AppSegmented, AppSelect } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconLandscape, IconPortrait } from '../components/icons';
import {
  SCREEN_TYPE_PRESETS,
  COLOR_MODEL_OPTIONS,
  CONVERSION_ALGORITHM_OPTIONS,
  IMAGE_FORMAT_OPTIONS,
  SCREEN_TYPE_OPTIONS,
  RENDER_MODE_OPTIONS,
  MIN_RENDER_INTERVAL_FLOOR,
  sensibleComboWarning,
  imageFormatHint,
  JPEG_QUALITY_DEFAULT,
  JPEG_QUALITY_MAX,
  JPEG_QUALITY_MIN,
  type ColorModel,
  type ConversionAlgorithm,
  type ImageFormat,
  type ScreenType,
  type RenderMode,
} from './deviceProfile';

const route = useRoute();
const router = useRouter();
const { confirm: confirmDialog } = useConfirmDialog();

const deviceId = Number(route.params.id);

// Orientation preserves its string-enum value contract; AppSegmented renders
// labeled (icon) options (design §4 control-mapping).
const orientationOptions: SegmentedOption<string>[] = [
  { value: 'landscape', label: 'Landscape', icon: IconLandscape },
  { value: 'portrait', label: 'Portrait', icon: IconPortrait },
];

// Device_Profile control option lists (segmented / select), sourced from the
// shared deviceProfile module so they stay in sync with the warning helper.
const screenTypeOptions: SegmentedOption<ScreenType | ''>[] = SCREEN_TYPE_OPTIONS;
const colorModelOptions = COLOR_MODEL_OPTIONS;
const conversionAlgorithmOptions = CONVERSION_ALGORITHM_OPTIONS;
const imageFormatOptions = IMAGE_FORMAT_OPTIONS;
// Render_Mode toggle options (label + per-option description).
const renderModeOptions: SegmentedOption<RenderMode>[] = RENDER_MODE_OPTIONS.map((o) => ({
  value: o.value,
  label: o.label,
}));

// Entity-scoped event log for this device
const eventQuery = ref<EventQuery>({ deviceId });
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const name = ref('');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
// Device_Profile fields (replace the old coarse colorMode).
const screenType = ref<ScreenType | ''>('');
const colorModel = ref<ColorModel>('1bit-mono');
const conversionAlgorithm = ref<ConversionAlgorithm>('dither');
const conversionThreshold = ref(128);
const imageFormat = ref<ImageFormat>('png');
const jpegQuality = ref(JPEG_QUALITY_DEFAULT);
// Render cadence (Phase 3). Defaults: lazy / 300s (overwritten on load).
const renderMode = ref<RenderMode>('lazy');
const minRenderIntervalSeconds = ref(300);
const error = ref('');
const submitting = ref(false);
const loading = ref(true);
const newDeviceToken = ref('');
const copied = ref(false);
const imageUrl = ref('');
const urlCopied = ref(false);
const tokenBoxRef = ref<HTMLElement | null>(null);

// Default dashboard assignment (page 0). The per-device default now lives on
// page 0's `defaultDashboardId` (Phase 2); the full ordered-page + schedule
// editor lives on the "Pages & Schedule" view.
const compatibleDashboards = ref<Dashboard[]>([]);
const layouts = ref<Layout[]>([]);
const selectedDashboardId = ref<number | ''>('');
const currentDashboardId = ref<number | null>(null);
const assignError = ref('');
const assignSuccess = ref(false);

// Dashboard options for AppSelect (styled native <select>); the leading empty
// entry preserves the previous disabled placeholder. Values keep their number
// type so the assignment payload stays contract-valid; '' is the "unset"
// sentinel matching the previous `number | ''` binding.
const dashboardSelectOptions = computed<{ value: number | ''; label: string }[]>(() => [
  { value: '', label: 'Select a dashboard...' },
  ...compatibleDashboards.value.map((d) => ({
    value: d.id,
    label: `${d.name} (${layoutName(d.layoutId)})`,
  })),
]);

// Map a dashboard's `layoutId` → the layout's display name (Flexible Layouts).
function layoutName(id: number): string {
  return layouts.value.find((l) => l.id === id)?.name ?? `Layout #${id}`;
}

// Hardware section toggle
const showHardware = ref(false);

// Inline advisory warning for a poor (colorModel, algorithm) pairing (Req 1.10).
// Informational note on how the chosen format treats this panel's colors.
const formatHint = computed(() => imageFormatHint(colorModel.value, imageFormat.value));

const comboWarning = computed(() =>
  sensibleComboWarning(colorModel.value, conversionAlgorithm.value),
);

// One-line description for the currently selected Render_Mode (shown beneath
// the toggle).
const renderModeDescription = computed(
  () => RENDER_MODE_OPTIONS.find((o) => o.value === renderMode.value)?.description ?? '',
);

// Applying a Screen_Type_Preset fills the profile fields with sensible defaults
// (Req 1.5); every field stays individually editable afterward.
function applyScreenType(value: ScreenType | ''): void {
  screenType.value = value;
  if (value === '') return;
  const preset = SCREEN_TYPE_PRESETS[value];
  colorModel.value = preset.colorModel;
  conversionAlgorithm.value = preset.conversionAlgorithm;
  imageFormat.value = preset.imageFormat;
}

onMounted(async () => {
  try {
    const device = await getDevice(deviceId);
    name.value = device.name;
    resolutionWidth.value = device.resolutionWidth;
    resolutionHeight.value = device.resolutionHeight;
    orientation.value = device.orientation;
    screenType.value = (device.screenType as ScreenType | null) ?? '';
    colorModel.value = device.colorModel as ColorModel;
    conversionAlgorithm.value = device.conversionAlgorithm as ConversionAlgorithm;
    conversionThreshold.value = device.conversionThreshold;
    imageFormat.value = device.imageFormat as ImageFormat;
    jpegQuality.value = device.jpegQuality ?? JPEG_QUALITY_DEFAULT;
    renderMode.value = device.renderMode as RenderMode;
    minRenderIntervalSeconds.value = device.minRenderIntervalSeconds;

    // Load compatible dashboards for assignment — orientation-only match (Req 1.6).
    const [allDashboards, allLayouts] = await Promise.all([listDashboards(), listLayouts()]);
    layouts.value = allLayouts;
    compatibleDashboards.value = allDashboards.filter((d) =>
      isDashboardCompatible(d.orientation, device.orientation),
    );

    // The per-device default dashboard is page 0's default (Phase 2). Load the
    // pages and pre-select page 0's current default, if any.
    const pages = await listDevicePages(deviceId);
    const page0 = pages.find((p) => p.pageOrder === 0);
    if (page0) {
      currentDashboardId.value = page0.defaultDashboardId;
      selectedDashboardId.value = page0.defaultDashboardId;
    }
  } catch {
    error.value = 'Failed to load device';
  } finally {
    loading.value = false;
  }
});

async function handleSubmit() {
  error.value = '';
  submitting.value = true;
  try {
    await updateDevice(deviceId, {
      name: name.value.trim(),
      resolutionWidth: resolutionWidth.value,
      resolutionHeight: resolutionHeight.value,
      orientation: orientation.value,
      colorModel: colorModel.value,
      conversionAlgorithm: conversionAlgorithm.value,
      conversionThreshold: conversionThreshold.value,
      imageFormat: imageFormat.value,
      jpegQuality: jpegQuality.value,
      renderMode: renderMode.value,
      minRenderIntervalSeconds: minRenderIntervalSeconds.value,
      ...(screenType.value ? { screenType: screenType.value } : {}),
    });
    await router.push('/');
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to update device (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}

async function handleRegenerateKey() {
  const ok = await confirmDialog({
    title: 'Regenerate Device Token',
    message: 'Regenerate device token? The current token will be permanently invalidated.',
    confirmLabel: 'Regenerate',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    const result = await regenerateDeviceToken(deviceId);
    newDeviceToken.value = result.deviceToken;

    try {
      const imageBaseUrl = await resolveImageBaseUrl();
      imageUrl.value = `${imageBaseUrl}/image?device_token=${encodeURIComponent(result.deviceToken)}`;
    } catch {
      imageUrl.value = `/image?device_token=${encodeURIComponent(result.deviceToken)}`;
    }

    await nextTick();
    tokenBoxRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to regenerate device token';
    } else {
      error.value = 'An unexpected error occurred';
    }
  }
}

async function handleAssignDashboard() {
  assignError.value = '';
  assignSuccess.value = false;
  if (!selectedDashboardId.value) return;
  try {
    // The per-device default dashboard is page 0's default (Phase 2). This
    // materializes page 0 if it does not exist yet.
    const page0 = await setPageDefault(deviceId, 0, Number(selectedDashboardId.value));
    currentDashboardId.value = page0.defaultDashboardId;
    assignSuccess.value = true;
    setTimeout(() => (assignSuccess.value = false), 3000);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      assignError.value = body?.error ?? 'Failed to assign dashboard';
    } else {
      assignError.value = 'An unexpected error occurred';
    }
  }
}

async function copyKey() {
  try {
    await navigator.clipboard.writeText(newDeviceToken.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  } catch {
    fallbackCopy(newDeviceToken.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  }
}

async function copyUrl() {
  try {
    await navigator.clipboard.writeText(imageUrl.value);
    urlCopied.value = true;
    setTimeout(() => (urlCopied.value = false), 2000);
  } catch {
    fallbackCopy(imageUrl.value);
    urlCopied.value = true;
    setTimeout(() => (urlCopied.value = false), 2000);
  }
}

function fallbackCopy(text: string) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '-9999px';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  document.execCommand('copy');
  document.body.removeChild(textarea);
}
</script>

<template>
  <div class="container">
    <h1>Edit Device</h1>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <div v-if="error" class="error-msg">{{ error }}</div>

      <!-- Device name -->
      <form @submit.prevent="handleSubmit">
        <div class="form-group">
          <label for="edit-name">Name</label>
          <input id="edit-name" v-model="name" type="text" data-testid="device-name" />
        </div>

        <!-- Default dashboard (page 0) — primary action -->
        <div class="section">
          <h2 class="section-title">Default Dashboard</h2>
          <p class="section-help">
            The dashboard shown on this device's first page when no schedule applies. Use
            <em>Manage Pages &amp; Schedule</em> for additional pages and time-based switching.
          </p>
          <div v-if="assignError" class="error-msg">{{ assignError }}</div>
          <div v-if="compatibleDashboards.length === 0" class="meta-muted">
            No compatible dashboards found. Create a dashboard with a matching orientation.
          </div>
          <div v-else class="assign-row">
            <AppSelect
              v-model="selectedDashboardId"
              :options="dashboardSelectOptions"
              class="assign-select"
              data-testid="assign-dashboard-select"
            />
            <button
              type="button"
              class="btn"
              :disabled="!selectedDashboardId || selectedDashboardId === currentDashboardId"
              @click="handleAssignDashboard"
              data-testid="assign-dashboard-btn"
            >
              Assign
            </button>
            <span v-if="assignSuccess" class="success-msg">Dashboard assigned successfully.</span>
          </div>
          <!-- Preview of selected dashboard -->
          <div v-if="selectedDashboardId" class="dashboard-preview">
            <img
              :src="`/api/dashboards/${selectedDashboardId}/preview.png`"
              :alt="'Dashboard preview'"
              class="preview-img"
              @error="($event.target as HTMLImageElement).style.display = 'none'"
            />
          </div>
          <!-- Link to pages & schedule management -->
          <div class="schedule-link">
            <button
              type="button"
              class="btn btn-secondary"
              @click="router.push(`/devices/${deviceId}/schedule`)"
              data-testid="manage-schedule-btn"
            >
              Manage Pages &amp; Schedule &rarr;
            </button>
            <span class="schedule-link-help">
              Add pages and set up time-based dashboard switching throughout the day
            </span>
          </div>
        </div>

        <!-- Hardware settings — collapsible, rarely changed -->
        <div class="section">
          <button type="button" class="section-toggle" @click="showHardware = !showHardware">
            <span class="toggle-icon">{{ showHardware ? '▾' : '▸' }}</span>
            Hardware Settings
            <span class="section-help-inline">Resolution, orientation, display profile</span>
          </button>

          <div v-if="showHardware" class="section-body">
            <div class="form-grid">
              <div class="form-group">
                <label for="edit-width">Resolution Width</label>
                <input
                  id="edit-width"
                  v-model.number="resolutionWidth"
                  type="number"
                  min="1"
                  data-testid="device-width"
                />
              </div>

              <div class="form-group">
                <label for="edit-height">Resolution Height</label>
                <input
                  id="edit-height"
                  v-model.number="resolutionHeight"
                  type="number"
                  min="1"
                  data-testid="device-height"
                />
              </div>

              <div class="form-group">
                <label id="edit-orientation-label">Orientation</label>
                <AppSegmented
                  v-model="orientation"
                  :options="orientationOptions"
                  aria-label="Orientation"
                  data-testid="device-orientation"
                />
              </div>

              <div class="form-group form-grid__full">
                <label id="edit-screen-type-label">Screen Type</label>
                <AppSegmented
                  :model-value="screenType"
                  :options="screenTypeOptions"
                  aria-label="Screen Type"
                  data-testid="device-screen-type"
                  @update:model-value="applyScreenType"
                />
                <p class="field-help">Applies sensible defaults; every field stays editable.</p>
              </div>

              <div class="form-group">
                <label for="edit-color-model">Color Model</label>
                <AppSelect
                  v-model="colorModel"
                  :options="colorModelOptions"
                  data-testid="device-color-model"
                />
              </div>

              <div class="form-group">
                <label for="edit-conversion-algorithm">Conversion Algorithm</label>
                <AppSelect
                  v-model="conversionAlgorithm"
                  :options="conversionAlgorithmOptions"
                  data-testid="device-conversion-algorithm"
                />
              </div>

              <div v-if="conversionAlgorithm === 'threshold'" class="form-group">
                <label for="edit-conversion-threshold">Threshold (0–255)</label>
                <input
                  id="edit-conversion-threshold"
                  v-model.number="conversionThreshold"
                  type="number"
                  min="0"
                  max="255"
                  data-testid="device-conversion-threshold"
                />
              </div>

              <div class="form-group">
                <label for="edit-image-format">Image Format</label>
                <AppSelect
                  v-model="imageFormat"
                  :options="imageFormatOptions"
                  data-testid="device-image-format"
                />
                <p v-if="formatHint" class="field-help" data-testid="device-image-format-hint">
                  {{ formatHint }}
                </p>
              </div>
              <div v-if="imageFormat === 'jpeg'" class="form-group">
                <label for="edit-jpeg-quality"
                  >JPEG Quality ({{ JPEG_QUALITY_MIN }}–{{ JPEG_QUALITY_MAX }})</label
                >
                <input
                  id="edit-jpeg-quality"
                  v-model.number="jpegQuality"
                  type="number"
                  :min="JPEG_QUALITY_MIN"
                  :max="JPEG_QUALITY_MAX"
                  data-testid="device-jpeg-quality"
                />
                <p class="field-help">Lower is smaller but shows more artifacts.</p>
              </div>

              <div class="form-group form-grid__full">
                <label id="edit-render-mode-label">Render Mode</label>
                <AppSegmented
                  v-model="renderMode"
                  :options="renderModeOptions"
                  aria-label="Render Mode"
                  data-testid="device-render-mode"
                />
                <p class="field-help" data-testid="device-render-mode-description">
                  {{ renderModeDescription }}
                </p>
              </div>

              <div class="form-group">
                <label for="edit-min-render-interval">Min Render Interval (seconds)</label>
                <input
                  id="edit-min-render-interval"
                  v-model.number="minRenderIntervalSeconds"
                  type="number"
                  :min="MIN_RENDER_INTERVAL_FLOOR"
                  step="30"
                  data-testid="device-min-render-interval"
                />
                <p class="field-help">
                  Minimum seconds between renders (the lazy floor and scheduler floor).
                </p>
              </div>

              <div v-if="comboWarning" class="form-group form-grid__full">
                <p class="combo-warning" data-testid="profile-combo-warning" role="alert">
                  {{ comboWarning }}
                </p>
              </div>
            </div>
          </div>
        </div>

        <div class="actions form-actions">
          <button type="submit" class="btn" :disabled="submitting" data-testid="device-save">
            {{ submitting ? 'Saving...' : 'Save Changes' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/')">Cancel</button>
        </div>
      </form>

      <hr class="section-divider" />

      <!-- Device Token section -->
      <div>
        <h2 class="section-title">Device Token</h2>
        <p class="section-help">
          Regenerate the device token. The current token will be invalidated immediately.
        </p>
        <button
          class="btn btn-danger"
          @click="handleRegenerateKey"
          data-testid="regenerate-key-btn"
        >
          Regenerate Device Token
        </button>

        <div
          v-if="newDeviceToken"
          ref="tokenBoxRef"
          class="api-key-box"
          data-testid="regenerated-key-display"
        >
          <h3 class="token-heading">New Device Token</h3>
          <p class="token-note">
            Copy this token now. It will <strong>not be shown again</strong>.
          </p>
          <div class="key-row">
            <code data-testid="regenerated-key-value">{{ newDeviceToken }}</code>
            <button class="btn" @click="copyKey">
              {{ copied ? 'Copied!' : 'Copy' }}
            </button>
          </div>

          <div v-if="imageUrl" class="url-block" data-testid="image-url-display">
            <h3 class="url-heading">Device Image URL</h3>
            <p class="url-note">
              Use this URL on the device to fetch its rendered dashboard image:
            </p>
            <div class="key-row">
              <code data-testid="image-url-value" class="url-code">{{ imageUrl }}</code>
              <button class="btn" @click="copyUrl" data-testid="copy-url-btn">
                {{ urlCopied ? 'Copied!' : 'Copy' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <hr class="section-divider" />

      <!-- Recent events for this device -->
      <div class="section">
        <EventLog
          :events="events"
          :loading="eventsLoading"
          show-refresh
          title="Recent events"
          subtitle="Trace events scoped to this device."
          empty-text="No events for this device."
          @refresh="reloadEvents"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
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

.section-divider {
  margin: var(--space-5) 0;
  border: none;
  border-top: 1px solid var(--color-border);
}

.form-actions {
  margin-bottom: var(--space-4);
}

.section-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-min);
  background: none;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  font-size: var(--font-md);
  font-weight: 600;
  cursor: pointer;
  width: 100%;
  text-align: left;
  color: var(--color-text);
}

.section-toggle:hover {
  background: var(--color-surface-alt);
}

.toggle-icon {
  font-size: var(--font-sm);
  width: 1rem;
  text-align: center;
}

.section-help-inline {
  font-weight: 400;
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  margin-left: auto;
}

.section-body {
  margin-top: var(--space-3);
  padding-left: var(--space-1);
}

.meta-muted {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  font-style: italic;
}

.field-help {
  margin-top: var(--space-1);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.combo-warning {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-warning);
  border-radius: var(--radius-md);
  background: var(--color-badge-pending-bg);
  color: var(--color-text);
  font-size: var(--font-sm);
}

.success-msg {
  color: var(--color-success);
  font-size: var(--font-sm);
}

.assign-row {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  flex-wrap: wrap;
}

.assign-select {
  flex: 1;
  min-width: 0;
}

.dashboard-preview {
  margin-top: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  background: #f5f5f5;
  max-width: 480px;
}

.preview-img {
  width: 100%;
  height: auto;
  max-height: 240px;
  object-fit: contain;
  display: block;
}

.schedule-link {
  margin-top: var(--space-4);
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding-top: var(--space-3);
  border-top: 1px solid var(--color-border);
  flex-wrap: wrap;
}

.schedule-link-help {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.api-key-box {
  background: var(--color-badge-pending-bg);
  border: 2px solid var(--color-warning);
  border-radius: var(--radius-lg);
  padding: var(--space-5);
  margin-top: var(--space-4);
}

.token-heading {
  color: var(--color-danger);
  margin-bottom: var(--space-2);
}

.token-note {
  margin-bottom: var(--space-3);
  font-size: var(--font-sm);
  color: var(--color-text);
}

.url-block {
  margin-top: var(--space-5);
}

.url-heading {
  margin-bottom: var(--space-2);
}

.url-note {
  margin-bottom: var(--space-2);
  font-size: var(--font-sm);
  color: var(--color-text);
}

.url-code {
  word-break: break-all;
}

.key-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  padding: var(--space-2);
}

.key-row code {
  flex: 1;
  min-width: 0;
  font-size: var(--font-sm);
  word-break: break-all;
}
</style>
