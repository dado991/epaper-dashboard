<script setup lang="ts">
import { ref, watch, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { createDashboard, getLayoutTemplates, ApiError, type LayoutTemplate } from '../api';

const router = useRouter();

const name = ref('');
const layoutTemplate = ref('single');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
const colorMode = ref('monochrome');
const boxBorderStyle = ref('none');
const boxBorderWidth = ref(1);
const boxBorderColor = ref('#000000');
const boxBackground = ref('transparent');
const refreshIntervalMinutes = ref(180);
const error = ref('');
const submitting = ref(false);
const templates = ref<Record<string, LayoutTemplate>>({});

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

onMounted(async () => {
  try {
    templates.value = await getLayoutTemplates();
  } catch {
    error.value = 'Failed to load layout templates';
  }
});

async function handleSubmit() {
  error.value = '';
  submitting.value = true;
  try {
    const dashboard = await createDashboard({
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
    await router.push(`/dashboards/${dashboard.id}/edit`);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to create dashboard (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="container">
    <h1>Create Dashboard</h1>

    <form @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
        <label for="dash-name">Name</label>
        <input id="dash-name" v-model="name" type="text" required data-testid="dashboard-name" />
      </div>

      <div class="form-group">
        <label for="dash-layout">Layout Template</label>
        <select id="dash-layout" v-model="layoutTemplate" data-testid="dashboard-layout">
          <option v-for="(tmpl, key) in templates" :key="key" :value="key">
            {{ tmpl.label }} ({{ tmpl.slotCount }} slot{{ tmpl.slotCount > 1 ? 's' : '' }})
          </option>
        </select>
      </div>

      <div class="form-group">
        <label for="dash-width">Resolution Width</label>
        <input
          id="dash-width"
          v-model.number="resolutionWidth"
          type="number"
          min="1"
          data-testid="dashboard-width"
        />
      </div>

      <div class="form-group">
        <label for="dash-height">Resolution Height</label>
        <input
          id="dash-height"
          v-model.number="resolutionHeight"
          type="number"
          min="1"
          data-testid="dashboard-height"
        />
      </div>

      <div class="form-group">
        <label for="dash-orientation">Orientation</label>
        <select id="dash-orientation" v-model="orientation" data-testid="dashboard-orientation">
          <option value="landscape">Landscape</option>
          <option value="portrait">Portrait</option>
        </select>
      </div>

      <div class="form-group">
        <label for="dash-color-mode">Color Mode</label>
        <select id="dash-color-mode" v-model="colorMode" data-testid="dashboard-color-mode">
          <option value="monochrome">Monochrome</option>
          <option value="color">Color</option>
        </select>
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
      </div>

      <hr style="margin: 1rem 0" />
      <h3 style="font-size: 0.95rem; margin-bottom: 0.5rem">Box Style</h3>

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

      <div class="actions" style="margin-top: 1rem">
        <button type="submit" class="btn" :disabled="submitting" data-testid="dashboard-submit">
          {{ submitting ? 'Creating...' : 'Create Dashboard' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="router.push('/dashboards')">
          Cancel
        </button>
      </div>
    </form>
  </div>
</template>
