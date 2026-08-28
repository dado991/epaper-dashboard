<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  createDevice,
  listDashboards,
  assignDashboardToDevice,
  resolveImageBaseUrl,
  ApiError,
  type Dashboard,
} from '../api';

const router = useRouter();

// Step control: 'form' -> 'assign' -> 'token'
const step = ref<'form' | 'assign' | 'token'>('form');

// Step 1 — Form fields
const name = ref('');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
const colorMode = ref('monochrome');
const error = ref('');
const submitting = ref(false);

// Step 2 — Dashboard assignment
const deviceId = ref(0);
const compatibleDashboards = ref<Dashboard[]>([]);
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
      colorMode: colorMode.value,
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
      const allDashboards = await listDashboards();
      compatibleDashboards.value = allDashboards.filter(
        (d) =>
          d.resolutionWidth === resolutionWidth.value &&
          d.resolutionHeight === resolutionHeight.value &&
          d.orientation === orientation.value &&
          d.colorMode === colorMode.value,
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
    await assignDashboardToDevice(deviceId.value, selectedDashboardId.value);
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
      <h2 style="color: #c0392b; margin-bottom: 0.5rem">Device Token Generated</h2>
      <p style="margin-bottom: 0.75rem; font-size: 0.9rem">
        Copy this token now. It will <strong>not be shown again</strong>.
      </p>
      <div class="key-row">
        <code data-testid="api-key-value">{{ deviceToken }}</code>
        <button class="btn" @click="copyKey" data-testid="copy-key-btn">
          {{ copied ? 'Copied!' : 'Copy' }}
        </button>
      </div>

      <!-- Pre-compiled image URL -->
      <div v-if="imageUrl" style="margin-top: 1.25rem" data-testid="image-url-display">
        <h3 style="margin-bottom: 0.5rem">Device Image URL</h3>
        <p style="margin-bottom: 0.5rem; font-size: 0.9rem">
          Use this URL on the device to fetch its rendered dashboard image:
        </p>
        <div class="key-row">
          <code data-testid="image-url-value" style="word-break: break-all">{{ imageUrl }}</code>
          <button class="btn" @click="copyUrl" data-testid="copy-url-btn">
            {{ urlCopied ? 'Copied!' : 'Copy' }}
          </button>
        </div>
      </div>

      <button
        class="btn"
        style="margin-top: 1rem"
        @click="router.push('/')"
        data-testid="go-to-devices-btn"
      >
        Go to Device List
      </button>
    </div>

    <!-- Step 2: Assign Dashboard -->
    <div v-else-if="step === 'assign'" data-testid="assign-step">
      <h2>Assign Dashboard</h2>
      <p style="margin-bottom: 1rem; font-size: 0.9rem; color: #555">
        Select a compatible dashboard for this device, or skip this step.
      </p>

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
              <span class="meta-item">{{ dashboard.layoutTemplate }}</span>
              <span class="meta-item">
                {{ dashboard.resolutionWidth }}×{{ dashboard.resolutionHeight }}
              </span>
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
          <button
            class="btn btn-secondary"
            data-testid="assign-skip-btn"
            @click="skipAssign"
          >
            Skip
          </button>
        </div>
      </template>

      <template v-else>
        <p style="margin-bottom: 1rem; font-size: 0.9rem; color: #888">
          No compatible dashboards found. Create a dashboard with matching resolution, orientation,
          and color mode.
        </p>
        <button
          class="btn"
          data-testid="assign-skip-btn"
          @click="skipAssign"
        >
          Continue
        </button>
      </template>
    </div>

    <!-- Step 1: Creation form -->
    <form v-else @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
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
        <label for="device-orientation">Orientation</label>
        <select id="device-orientation" v-model="orientation" data-testid="device-orientation">
          <option value="landscape">Landscape</option>
          <option value="portrait">Portrait</option>
        </select>
      </div>

      <div class="form-group">
        <label for="device-color-mode">Color Mode</label>
        <select id="device-color-mode" v-model="colorMode" data-testid="device-color-mode">
          <option value="monochrome">Monochrome</option>
          <option value="color">Color</option>
        </select>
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
  background: #fff3cd;
  border: 2px solid #ffc107;
  border-radius: 8px;
  padding: 1.5rem;
  margin-bottom: 1.5rem;
}

.key-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  background: #fff;
  border: 1px solid #ddd;
  border-radius: 4px;
  padding: 0.5rem;
}

.key-row code {
  flex: 1;
  font-size: 0.85rem;
  word-break: break-all;
}

.dashboard-options {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1.25rem;
}

.dashboard-option {
  cursor: pointer;
  border: 2px solid #e0e0e0;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.dashboard-option .card-preview {
  border-bottom: 1px solid #f0f0f0;
  margin: -1rem -1rem 0.75rem -1rem;
  border-radius: 6px 6px 0 0;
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
  border-color: #999;
}

.dashboard-option--selected {
  border-color: #333;
  box-shadow: 0 0 0 1px #333;
}

.assign-actions {
  display: flex;
  gap: 0.5rem;
}
</style>
