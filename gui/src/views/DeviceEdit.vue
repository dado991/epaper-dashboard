<script setup lang="ts">
import { ref, onMounted, nextTick } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getDevice,
  updateDevice,
  regenerateDeviceToken,
  listDashboards,
  assignDashboardToDevice,
  resolveImageBaseUrl,
  ApiError,
  type Dashboard,
  type EventQuery,
} from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import { useEventLog } from '../composables/useEventLog';
import EventLog from '../components/EventLog.vue';

const route = useRoute();
const router = useRouter();
const { confirm: confirmDialog } = useConfirmDialog();

const deviceId = Number(route.params.id);

// Entity-scoped event log for this device
const eventQuery = ref<EventQuery>({ deviceId });
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const name = ref('');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
const colorMode = ref('monochrome');
const error = ref('');
const submitting = ref(false);
const loading = ref(true);
const newDeviceToken = ref('');
const copied = ref(false);
const imageUrl = ref('');
const urlCopied = ref(false);
const tokenBoxRef = ref<HTMLElement | null>(null);

// Dashboard assignment
const compatibleDashboards = ref<Dashboard[]>([]);
const selectedDashboardId = ref<number | ''>('');
const currentDashboardId = ref<number | null>(null);
const assignError = ref('');
const assignSuccess = ref(false);

// Hardware section toggle
const showHardware = ref(false);

onMounted(async () => {
  try {
    const device = await getDevice(deviceId);
    name.value = device.name;
    resolutionWidth.value = device.resolutionWidth;
    resolutionHeight.value = device.resolutionHeight;
    orientation.value = device.orientation;
    colorMode.value = device.colorMode;
    currentDashboardId.value = device.activeDashboardId;

    // Load compatible dashboards for assignment
    const allDashboards = await listDashboards();
    compatibleDashboards.value = allDashboards.filter(
      (d) =>
        d.resolutionWidth === device.resolutionWidth &&
        d.resolutionHeight === device.resolutionHeight &&
        d.orientation === device.orientation &&
        d.colorMode === device.colorMode,
    );

    // Pre-select the currently assigned dashboard
    if (device.activeDashboardId) {
      selectedDashboardId.value = device.activeDashboardId;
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
    await assignDashboardToDevice(deviceId, Number(selectedDashboardId.value));
    currentDashboardId.value = Number(selectedDashboardId.value);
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

        <!-- Dashboard assignment — primary action -->
        <div class="section">
          <h2 class="section-title">Dashboard</h2>
          <p class="section-help">Select which dashboard to display on this device.</p>
          <div v-if="assignError" class="error-msg">{{ assignError }}</div>
          <div v-if="compatibleDashboards.length === 0" class="meta-muted">
            No compatible dashboards found. Create a dashboard with matching resolution,
            orientation, and color mode.
          </div>
          <div v-else class="assign-row">
            <select v-model="selectedDashboardId" data-testid="assign-dashboard-select">
              <option value="" disabled>Select a dashboard...</option>
              <option v-for="d in compatibleDashboards" :key="d.id" :value="d.id">
                {{ d.name }} ({{ d.layoutTemplate }})
              </option>
            </select>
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
          <!-- Link to schedule management -->
          <div class="schedule-link">
            <button
              type="button"
              class="btn btn-secondary"
              @click="router.push(`/devices/${deviceId}/schedule`)"
              data-testid="manage-schedule-btn"
            >
              Manage Schedule &rarr;
            </button>
            <span class="schedule-link-help">
              Set up time-based dashboard switching throughout the day
            </span>
          </div>
        </div>

        <!-- Hardware settings — collapsible, rarely changed -->
        <div class="section">
          <button type="button" class="section-toggle" @click="showHardware = !showHardware">
            <span class="toggle-icon">{{ showHardware ? '▾' : '▸' }}</span>
            Hardware Settings
            <span class="section-help-inline">Resolution, orientation, color mode</span>
          </button>

          <div v-if="showHardware" class="section-body">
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
          </div>
        </div>

        <div class="actions" style="margin-bottom: 1rem">
          <button type="submit" class="btn" :disabled="submitting" data-testid="device-save">
            {{ submitting ? 'Saving...' : 'Save Changes' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/')">Cancel</button>
        </div>
      </form>

      <hr style="margin: 1.5rem 0" />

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
          <h3 style="color: #c0392b; margin-bottom: 0.5rem">New Device Token</h3>
          <p style="margin-bottom: 0.75rem; font-size: 0.9rem">
            Copy this token now. It will <strong>not be shown again</strong>.
          </p>
          <div class="key-row">
            <code data-testid="regenerated-key-value">{{ newDeviceToken }}</code>
            <button class="btn" @click="copyKey">
              {{ copied ? 'Copied!' : 'Copy' }}
            </button>
          </div>

          <div v-if="imageUrl" style="margin-top: 1.25rem" data-testid="image-url-display">
            <h3 style="margin-bottom: 0.5rem">Device Image URL</h3>
            <p style="margin-bottom: 0.5rem; font-size: 0.9rem">
              Use this URL on the device to fetch its rendered dashboard image:
            </p>
            <div class="key-row">
              <code data-testid="image-url-value" style="word-break: break-all">{{
                imageUrl
              }}</code>
              <button class="btn" @click="copyUrl" data-testid="copy-url-btn">
                {{ urlCopied ? 'Copied!' : 'Copy' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <hr style="margin: 1.5rem 0" />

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
  margin-bottom: 1.5rem;
}

.section-title {
  font-size: 1.1rem;
  margin-bottom: 0.25rem;
}

.section-help {
  font-size: 0.9rem;
  color: #666;
  margin-bottom: 0.75rem;
}

.section-toggle {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  background: none;
  border: 1px solid #e0e0e0;
  border-radius: 6px;
  padding: 0.6rem 0.8rem;
  font-size: 1rem;
  font-weight: 600;
  cursor: pointer;
  width: 100%;
  text-align: left;
  color: #333;
}

.section-toggle:hover {
  background: #f8f8f8;
}

.toggle-icon {
  font-size: 0.85rem;
  width: 1rem;
  text-align: center;
}

.section-help-inline {
  font-weight: 400;
  font-size: 0.85rem;
  color: #999;
  margin-left: auto;
}

.section-body {
  margin-top: 0.75rem;
  padding-left: 0.25rem;
}

.meta-muted {
  color: #999;
  font-size: 0.9rem;
  font-style: italic;
}

.success-msg {
  color: #27ae60;
  font-size: 0.9rem;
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

.dashboard-preview {
  margin-top: 0.75rem;
  border: 1px solid #e0e0e0;
  border-radius: 6px;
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
  margin-top: 1rem;
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding-top: 0.75rem;
  border-top: 1px solid #f0f0f0;
}

.schedule-link-help {
  font-size: 0.85rem;
  color: #888;
}

.api-key-box {
  background: #fff3cd;
  border: 2px solid #ffc107;
  border-radius: 8px;
  padding: 1.5rem;
  margin-top: 1rem;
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
</style>
