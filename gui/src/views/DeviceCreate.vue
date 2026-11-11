<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  createDevice,
  listDashboards,
  listLayouts,
  setPageDefault,
  resolveImageBaseUrl,
  isDashboardCompatible,
  ApiError,
  type Dashboard,
  type Layout,
} from '../api';
import { AppSegmented, AppSelect } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconLandscape, IconPortrait } from '../components/icons';
import { deviceCompatibilityLabel } from './dashboardFields';
import { computed } from 'vue';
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

const router = useRouter();

// Orientation preserves its string-enum value contract; AppSegmented renders
// labeled (icon) options (design §4 control-mapping).
const orientationOptions: SegmentedOption<string>[] = [
  { value: 'landscape', label: 'Landscape', icon: IconLandscape },
  { value: 'portrait', label: 'Portrait', icon: IconPortrait },
];

// Device_Profile control option lists (shared with the warning helper).
const screenTypeOptions: SegmentedOption<ScreenType | ''>[] = SCREEN_TYPE_OPTIONS;
const colorModelOptions = COLOR_MODEL_OPTIONS;
const conversionAlgorithmOptions = CONVERSION_ALGORITHM_OPTIONS;
const imageFormatOptions = IMAGE_FORMAT_OPTIONS;
// Render_Mode toggle options (label + per-option description).
const renderModeOptions: SegmentedOption<RenderMode>[] = RENDER_MODE_OPTIONS.map((o) => ({
  value: o.value,
  label: o.label,
}));

// Step control: 'form' -> 'assign' -> 'token'
const step = ref<'form' | 'assign' | 'token'>('form');

// Step 1 — Form fields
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
// Render cadence (Phase 3). Defaults: lazy / 300s.
const renderMode = ref<RenderMode>('lazy');
const minRenderIntervalSeconds = ref(300);
const error = ref('');
const submitting = ref(false);

// One-line description for the currently selected Render_Mode (shown beneath
// the toggle).
const renderModeDescription = computed(
  () => RENDER_MODE_OPTIONS.find((o) => o.value === renderMode.value)?.description ?? '',
);

// Inline advisory warning for a poor (colorModel, algorithm) pairing (Req 1.10).
// Informational note on how the chosen format treats this panel's colors.
const formatHint = computed(() => imageFormatHint(colorModel.value, imageFormat.value));

const comboWarning = computed(() =>
  sensibleComboWarning(colorModel.value, conversionAlgorithm.value),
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

// Step 2 — Dashboard assignment
const deviceId = ref(0);
const compatibleDashboards = ref<Dashboard[]>([]);
const layouts = ref<Layout[]>([]);

// Map a dashboard's `layoutId` → the layout's display name (Flexible Layouts
// replaced the former `layoutTemplate` string with a `layoutId` reference).
function layoutName(id: number): string {
  return layouts.value.find((l) => l.id === id)?.name ?? `Layout #${id}`;
}
const selectedDashboardId = ref<number | null>(null);
const loadingDashboards = ref(false);
const assigning = ref(false);
const assignError = ref('');

// Step 3 — Device token display
const deviceToken = ref('');
const copied = ref(false);
const imageUrl = ref('');
const urlCopied = ref(false);

// Preview thumbnails for dashboard cards
const previewHidden = ref<Record<number, boolean>>({});

function onPreviewError(_event: Event, id: number) {
  previewHidden.value[id] = true;
}

async function handleSubmit() {
  error.value = '';

  if (!name.value.trim()) {
    error.value = 'Device name is required';
    return;
  }

  submitting.value = true;
  try {
    const result = await createDevice({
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

    // Store device info for later steps
    deviceId.value = result.id;
    deviceToken.value = result.deviceToken;

    // Build the image URL
    try {
      const imageBaseUrl = await resolveImageBaseUrl();
      imageUrl.value = `${imageBaseUrl}/image?device_token=${encodeURIComponent(result.deviceToken)}`;
    } catch {
      imageUrl.value = `/image?device_token=${encodeURIComponent(result.deviceToken)}`;
    }

    // Transition to step 2 — load compatible dashboards
    loadingDashboards.value = true;
    step.value = 'assign';
    try {
      const [allDashboards, allLayouts] = await Promise.all([listDashboards(), listLayouts()]);
      layouts.value = allLayouts;
      // Orientation-only compatibility match (Req 1.6).
      compatibleDashboards.value = allDashboards.filter((d) =>
        isDashboardCompatible(d.orientation, orientation.value),
      );
    } catch {
      // If we can't load dashboards, still allow proceeding
      compatibleDashboards.value = [];
    } finally {
      loadingDashboards.value = false;
    }
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to create device (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}

async function handleAssign() {
  if (selectedDashboardId.value === null) return;

  assignError.value = '';
  assigning.value = true;
  try {
    // The per-device default dashboard is page 0's default (Phase 2); this
    // materializes page 0 for the freshly-created device.
    await setPageDefault(deviceId.value, 0, selectedDashboardId.value);
    step.value = 'token';
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      assignError.value = body?.error ?? `Failed to assign dashboard (${err.status})`;
    } else {
      assignError.value = 'An unexpected error occurred';
    }
  } finally {
    assigning.value = false;
  }
}

function skipAssign() {
  step.value = 'token';
}

function fallbackCopy(text: string): boolean {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let success = false;
  try {
    success = document.execCommand('copy');
  } catch {
    success = false;
  }
  document.body.removeChild(textarea);
  return success;
}

async function copyKey() {
  let success = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(deviceToken.value);
      success = true;
    } catch {
      success = fallbackCopy(deviceToken.value);
    }
  } else {
    success = fallbackCopy(deviceToken.value);
  }

  if (success) {
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  }
}

async function copyUrl() {
  let success = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(imageUrl.value);
      success = true;
    } catch {
      success = fallbackCopy(imageUrl.value);
    }
  } else {
    success = fallbackCopy(imageUrl.value);
  }

  if (success) {
    urlCopied.value = true;
    setTimeout(() => (urlCopied.value = false), 2000);
  }
}
</script>

<template>
  <div class="container">
    <h1>Create Device</h1>

    <!-- Step 3: Device Token display -->
    <div v-if="step === 'token'" class="api-key-box" data-testid="api-key-display">
      <h2 class="token-heading">Device Token Generated</h2>
      <p class="token-note">Copy this token now. It will <strong>not be shown again</strong>.</p>
      <div class="key-row">
        <code data-testid="api-key-value">{{ deviceToken }}</code>
        <button class="btn" @click="copyKey" data-testid="copy-key-btn">
          {{ copied ? 'Copied!' : 'Copy' }}
        </button>
      </div>

      <!-- Pre-compiled image URL -->
      <div v-if="imageUrl" class="url-block" data-testid="image-url-display">
        <h3 class="url-heading">Device Image URL</h3>
        <p class="url-note">Use this URL on the device to fetch its rendered dashboard image:</p>
        <div class="key-row">
          <code data-testid="image-url-value" class="url-code">{{ imageUrl }}</code>
          <button class="btn" @click="copyUrl" data-testid="copy-url-btn">
            {{ urlCopied ? 'Copied!' : 'Copy' }}
          </button>
        </div>
      </div>

      <button class="btn go-devices-btn" @click="router.push('/')" data-testid="go-to-devices-btn">
        Go to Device List
      </button>
    </div>

    <!-- Step 2: Assign Dashboard -->
    <div v-else-if="step === 'assign'" data-testid="assign-step">
      <h2>Assign Dashboard</h2>
      <p class="assign-intro">Select a compatible dashboard for this device, or skip this step.</p>

      <div v-if="assignError" class="error-msg">{{ assignError }}</div>

      <div v-if="loadingDashboards">Loading dashboards...</div>

      <template v-else-if="compatibleDashboards.length > 0">
        <div class="dashboard-options">
          <div
            v-for="dashboard in compatibleDashboards"
            :key="dashboard.id"
            :class="[
              'card',
              'dashboard-option',
              { 'dashboard-option--selected': selectedDashboardId === dashboard.id },
            ]"
            :data-testid="`dashboard-option-${dashboard.id}`"
            @click="selectedDashboardId = dashboard.id"
          >
            <div class="card-preview">
              <img
                v-if="!previewHidden[dashboard.id]"
                :src="`/api/dashboards/${dashboard.id}/preview.png`"
                :alt="`Preview of ${dashboard.name}`"
                class="preview-img"
                loading="lazy"
                @error="onPreviewError($event, dashboard.id)"
              />
              <span v-else class="meta-muted">No preview</span>
            </div>
            <div class="card-header">
              <span class="card-title">{{ dashboard.name }}</span>
            </div>
            <div class="card-meta">
              <span class="meta-item">{{ layoutName(dashboard.layoutId) }}</span>
              <span class="meta-item">{{ deviceCompatibilityLabel(dashboard.orientation) }}</span>
            </div>
          </div>
        </div>

        <div class="assign-actions">
          <button
            class="btn"
            :disabled="selectedDashboardId === null || assigning"
            data-testid="assign-continue-btn"
            @click="handleAssign"
          >
            {{ assigning ? 'Assigning...' : 'Assign & Continue' }}
          </button>
          <button class="btn btn-secondary" data-testid="assign-skip-btn" @click="skipAssign">
            Skip
          </button>
        </div>
      </template>

      <template v-else>
        <p class="assign-empty">
          No compatible dashboards found. Create a dashboard with a matching orientation.
        </p>
        <button class="btn" data-testid="assign-skip-btn" @click="skipAssign">Continue</button>
      </template>
    </div>

    <!-- Step 1: Creation form -->
    <form v-else @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-grid">
        <div class="form-group form-grid__full">
          <label for="device-name">Name</label>
          <input id="device-name" v-model="name" type="text" data-testid="device-name" />
        </div>

        <div class="form-group">
          <label for="device-width">Resolution Width</label>
          <input
            id="device-width"
            v-model.number="resolutionWidth"
            type="number"
            min="1"
            data-testid="device-width"
          />
        </div>

        <div class="form-group">
          <label for="device-height">Resolution Height</label>
          <input
            id="device-height"
            v-model.number="resolutionHeight"
            type="number"
            min="1"
            data-testid="device-height"
          />
        </div>

        <div class="form-group">
          <label id="device-orientation-label">Orientation</label>
          <AppSegmented
            v-model="orientation"
            :options="orientationOptions"
            aria-label="Orientation"
            data-testid="device-orientation"
          />
        </div>

        <div class="form-group form-grid__full">
          <label id="device-screen-type-label">Screen Type</label>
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
          <label for="device-color-model">Color Model</label>
          <AppSelect
            v-model="colorModel"
            :options="colorModelOptions"
            data-testid="device-color-model"
          />
        </div>

        <div class="form-group">
          <label for="device-conversion-algorithm">Conversion Algorithm</label>
          <AppSelect
            v-model="conversionAlgorithm"
            :options="conversionAlgorithmOptions"
            data-testid="device-conversion-algorithm"
          />
        </div>

        <div v-if="conversionAlgorithm === 'threshold'" class="form-group">
          <label for="device-conversion-threshold">Threshold (0–255)</label>
          <input
            id="device-conversion-threshold"
            v-model.number="conversionThreshold"
            type="number"
            min="0"
            max="255"
            data-testid="device-conversion-threshold"
          />
        </div>

        <div class="form-group">
          <label for="device-image-format">Image Format</label>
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
          <label for="device-jpeg-quality"
            >JPEG Quality ({{ JPEG_QUALITY_MIN }}–{{ JPEG_QUALITY_MAX }})</label
          >
          <input
            id="device-jpeg-quality"
            v-model.number="jpegQuality"
            type="number"
            :min="JPEG_QUALITY_MIN"
            :max="JPEG_QUALITY_MAX"
            data-testid="device-jpeg-quality"
          />
          <p class="field-help">Lower is smaller but shows more artifacts.</p>
        </div>

        <div class="form-group form-grid__full">
          <label id="device-render-mode-label">Render Mode</label>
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
          <label for="device-min-render-interval">Min Render Interval (seconds)</label>
          <input
            id="device-min-render-interval"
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

      <div class="actions">
        <button type="submit" class="btn" :disabled="submitting" data-testid="device-submit">
          {{ submitting ? 'Creating...' : 'Create Device' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="router.push('/')">Cancel</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.api-key-box {
  background: var(--color-badge-pending-bg);
  border: 2px solid var(--color-warning);
  border-radius: var(--radius-lg);
  padding: var(--space-5);
  margin-bottom: var(--space-5);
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

.go-devices-btn {
  margin-top: var(--space-4);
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

.assign-intro {
  margin-bottom: var(--space-4);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.assign-empty {
  margin-bottom: var(--space-4);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.dashboard-options {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: var(--space-3);
  margin-bottom: var(--space-5);
}

.dashboard-option {
  cursor: pointer;
  border: 2px solid var(--color-border);
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.dashboard-option .card-preview {
  border-bottom: 1px solid var(--color-border);
  margin: -1rem -1rem 0.75rem -1rem;
  border-radius: var(--radius-md) var(--radius-md) 0 0;
  overflow: hidden;
  background: #f5f5f5;
  min-height: 60px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.dashboard-option .preview-img {
  width: 100%;
  height: auto;
  max-height: 150px;
  object-fit: contain;
  display: block;
}

.dashboard-option:hover {
  border-color: var(--color-text-muted);
}

.dashboard-option--selected {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 1px var(--color-primary);
}

.assign-actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
}
</style>
