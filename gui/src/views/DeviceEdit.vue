<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getDevice, updateDevice, regenerateApiKey, listDashboards, assignDashboardToDevice, getImageBaseUrl, ApiError, type Dashboard } from '../api';

const route = useRoute();
const router = useRouter();

const deviceId = Number(route.params.id);

const name = ref('');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
const colorMode = ref('monochrome');
const error = ref('');
const submitting = ref(false);
const loading = ref(true);
const newApiKey = ref('');
const copied = ref(false);
const imageUrl = ref('');
const urlCopied = ref(false);
const compatibleDashboards = ref<Dashboard[]>([]);
const selectedDashboardId = ref<number | ''>('');
const assignError = ref('');
const assignSuccess = ref(false);

onMounted(async () => {
  try {
    const device = await getDevice(deviceId);
    name.value = device.name;
    resolutionWidth.value = device.resolutionWidth;
    resolutionHeight.value = device.resolutionHeight;
    orientation.value = device.orientation;
    colorMode.value = device.colorMode;

    // Load compatible dashboards for assignment
    const allDashboards = await listDashboards();
    compatibleDashboards.value = allDashboards.filter(
      (d) =>
        d.resolutionWidth === device.resolutionWidth &&
        d.resolutionHeight === device.resolutionHeight &&
        d.orientation === device.orientation &&
        d.colorMode === device.colorMode,
    );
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
      colorMode: colorMode.value,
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
  if (!confirm('Regenerate API key? The current key will be permanently invalidated.')) return;
  try {
    const result = await regenerateApiKey(deviceId);
    newApiKey.value = result.apiKey;

    // Build the pre-compiled image URL for the device
    try {
      const { imageBaseUrl } = await getImageBaseUrl();
      imageUrl.value = `${imageBaseUrl}/image?api_key=${encodeURIComponent(result.apiKey)}`;
    } catch {
      imageUrl.value = `/image?api_key=${encodeURIComponent(result.apiKey)}`;
    }
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? 'Failed to regenerate API key';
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
    await assignDashboardToDevice(deviceId, Number(selectedDashboardId.value));
    assignSuccess.value = true;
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
    await navigator.clipboard.writeText(newApiKey.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  } catch {
    // Fallback for non-secure contexts
    fallbackCopy(newApiKey.value);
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
    // Fallback for non-secure contexts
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
    <div style="display: flex; justify-content: space-between; align-items: center">
      <h1>Edit Device</h1>
      <div class="actions">
        <button class="btn btn-secondary" @click="router.push('/')">← Back to Devices</button>
        <button class="btn btn-secondary" @click="router.push('/widgets')">Widgets</button>
        <button class="btn btn-secondary" @click="router.push('/dashboards')">Dashboards</button>
      </div>
    </div>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <!-- Regenerated key display -->
      <div v-if="newApiKey" class="api-key-box" data-testid="regenerated-key-display">
        <h2 style="color: #c0392b; margin-bottom: 0.5rem">New API Key</h2>
        <p style="margin-bottom: 0.75rem; font-size: 0.9rem">
          Copy this key now. It will <strong>not be shown again</strong>.
        </p>
        <div class="key-row">
          <code data-testid="regenerated-key-value">{{ newApiKey }}</code>
          <button class="btn" @click="copyKey">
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
      </div>

      <form @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg">{{ error }}</div>

        <div class="form-group">
          <label for="edit-name">Name</label>
          <input id="edit-name" v-model="name" type="text" data-testid="device-name" />
        </div>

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
          <label for="edit-orientation">Orientation</label>
          <select id="edit-orientation" v-model="orientation" data-testid="device-orientation">
            <option value="landscape">Landscape</option>
            <option value="portrait">Portrait</option>
          </select>
        </div>

        <div class="form-group">
          <label for="edit-color-mode">Color Mode</label>
          <select id="edit-color-mode" v-model="colorMode" data-testid="device-color-mode">
            <option value="monochrome">Monochrome</option>
            <option value="color">Color</option>
          </select>
        </div>

        <div class="actions" style="margin-bottom: 1rem">
          <button type="submit" class="btn" :disabled="submitting" data-testid="device-save">
            {{ submitting ? 'Saving...' : 'Save Changes' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/')">Cancel</button>
        </div>
      </form>

      <hr style="margin: 1.5rem 0" />

      <div>
        <h2 style="font-size: 1.1rem; margin-bottom: 0.5rem">API Key</h2>
        <p style="font-size: 0.9rem; color: #666; margin-bottom: 0.75rem">
          Regenerate the API key for this device. The current key will be invalidated immediately.
        </p>
        <button class="btn btn-danger" @click="handleRegenerateKey" data-testid="regenerate-key-btn">
          Regenerate API Key
        </button>
      </div>

      <hr style="margin: 1.5rem 0" />

      <div>
        <h2 style="font-size: 1.1rem; margin-bottom: 0.5rem">Assign Dashboard</h2>
        <p style="font-size: 0.9rem; color: #666; margin-bottom: 0.75rem">
          Select a compatible dashboard to display on this device.
        </p>
        <div v-if="assignError" class="error-msg">{{ assignError }}</div>
        <div v-if="assignSuccess" style="color: #27ae60; margin-bottom: 0.5rem; font-size: 0.9rem">
          Dashboard assigned successfully.
        </div>
        <div v-if="compatibleDashboards.length === 0" style="color: #888; font-size: 0.9rem">
          No compatible dashboards found. Create a dashboard with matching resolution, orientation, and color mode.
        </div>
        <div v-else class="assign-row">
          <select v-model="selectedDashboardId" data-testid="assign-dashboard-select">
            <option value="">Select a dashboard...</option>
            <option v-for="d in compatibleDashboards" :key="d.id" :value="d.id">
              {{ d.name }} ({{ d.layoutTemplate }})
            </option>
          </select>
          <button
            class="btn"
            :disabled="!selectedDashboardId"
            @click="handleAssignDashboard"
            data-testid="assign-dashboard-btn"
          >
            Assign
          </button>
        </div>
      </div>
    </template>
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

.assign-row {
  display: flex;
  gap: 0.75rem;
  align-items: center;
}

.assign-row select {
  flex: 1;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
}
</style>
