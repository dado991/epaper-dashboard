<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { createDashboard, listLayouts, ApiError, type Layout } from '../api';
import { AppSegmented, AppSelect, AppSwitch, AppInfoTooltip } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconLandscape, IconPortrait } from '../components/icons';
import { DEVICE_COMPATIBILITY_HINT } from './dashboardFields';

const router = useRouter();

const name = ref('');
const layoutId = ref<number | ''>('');
// Device_Compatibility filter — defaults to 'both' (assignable to any device).
const orientation = ref('both');
const boxBorderStyle = ref('none');
const boxBorderWidth = ref(1);
const boxBorderColor = ref('#000000');
const boxBackground = ref('transparent');
const refreshIntervalMinutes = ref(180);
const error = ref('');
const submitting = ref(false);
const layouts = ref<Layout[]>([]);

// Device_Compatibility — the dashboard's orientation filter. 'landscape' /
// 'portrait' lock it to a matching device; 'both' fits either. (Resolution and
// color now live on the device, so those controls were removed.)
const orientationOptions: SegmentedOption<string>[] = [
  { value: 'landscape', label: 'Landscape', icon: IconLandscape },
  { value: 'portrait', label: 'Portrait', icon: IconPortrait },
  { value: 'both', label: 'Both' },
];

// Border style keeps its string-enum contract via a styled native <select>.
const borderStyleOptions: { value: string; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'solid', label: 'Solid' },
  { value: 'dashed', label: 'Dashed' },
  { value: 'dotted', label: 'Dotted' },
];

// Layout_Picker: a single combined list from `listLayouts()` — built-ins first
// (ordered by `builtinKey`), then customs (ascending id). The API already
// returns that order, so we preserve it. Binds `layoutId` (number). Req 9.8.
const layoutOptions = computed<{ value: number | ''; label: string }[]>(() => [
  { value: '', label: 'Select a layout...' },
  ...layouts.value.map((l) => ({
    value: l.id,
    label: l.builtinKey ? `${l.name} (built-in)` : l.name,
  })),
]);

// The Transparent switch flips boxBackground between the 'transparent' sentinel
// and an opaque hex; the color picker is disabled while transparent (preserves
// prior behavior + payload contract).
const isTransparent = computed<boolean>({
  get: () => boxBackground.value === 'transparent',
  set: (value) => {
    boxBackground.value = value ? 'transparent' : '#ffffff';
  },
});

onMounted(async () => {
  try {
    layouts.value = await listLayouts();
    // Default to the first layout (built-in `single`) when available.
    if (layoutId.value === '' && layouts.value.length > 0) {
      layoutId.value = layouts.value[0]!.id;
    }
  } catch {
    error.value = 'Failed to load layouts';
  }
});

async function handleSubmit() {
  error.value = '';
  if (typeof layoutId.value !== 'number') {
    error.value = 'Please select a layout';
    return;
  }
  submitting.value = true;
  try {
    const dashboard = await createDashboard({
      name: name.value.trim(),
      layoutId: layoutId.value,
      orientation: orientation.value,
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

      <div class="form-grid">
        <div class="form-group form-grid__full">
          <label for="dash-name">Name</label>
          <input id="dash-name" v-model="name" type="text" required data-testid="dashboard-name" />
        </div>

        <div class="form-group form-grid__full">
          <label for="dash-layout">Layout</label>
          <AppSelect v-model="layoutId" :options="layoutOptions" data-testid="dashboard-layout" />
        </div>

        <div class="form-group">
          <label id="dash-orientation-label">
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

<style scoped>
.section-divider {
  margin: var(--space-4) 0;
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

.bg-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.form-actions {
  margin-top: var(--space-4);
}
</style>
