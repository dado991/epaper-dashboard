<script setup lang="ts">
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import { updateWidget, ApiError } from '../../api';
import { AppRadioGroup, AppSlider, AppCollapsible } from '../controls';
import type { RadioOption } from '../controls/AppRadioGroup.vue';

export interface TypeFormExposed {
  buildConfig(): Record<string, unknown>;
}

const props = defineProps<{
  widgetId: number;
  widgetType: string;
  initialName: string;
  initialRefreshIntervalMinutes: number;
  initialConversionMode: string;
  initialThresholdValue: number;
}>();

// Clone/Delete act on the whole widget, so the shell delegates them to the
// parent (WidgetEdit) which owns the API calls + navigation.
defineEmits<{ clone: []; delete: [] }>();

const router = useRouter();

const name = ref(props.initialName);
const refreshIntervalMinutes = ref(props.initialRefreshIntervalMinutes);
const conversionMode = ref(props.initialConversionMode);
const thresholdValue = ref(props.initialThresholdValue);
const error = ref('');
const saved = ref(false);
const submitting = ref(false);

// Grayscale Conversion Method → AppRadioGroup radio cards (design §4). The
// value contract is preserved exactly: each option still reports the same
// string enum (`none`/`dither`/`threshold`/`grayscale4`/`dither4`). The long
// per-option descriptions stay visible as the radio-card descriptions.
const conversionOptions: RadioOption<string>[] = [
  {
    value: 'none',
    label: 'None',
    description: 'No quantization, keep the original grayscale/color.',
  },
  {
    value: 'dither',
    label: 'Dither',
    description: 'Simulates shades of gray using a dot pattern (Floyd-Steinberg).',
  },
  {
    value: 'threshold',
    label: 'Threshold',
    description: 'Pixels above a brightness cutoff become white, the rest become black.',
  },
  {
    value: 'grayscale4',
    label: '4-level grayscale',
    description: 'Snaps each pixel to one of 4 gray shades (sharper, may band).',
  },
  {
    value: 'dither4',
    label: '4-level dither',
    description: 'Floyd-Steinberg across 4 gray shades (best for photos/gradients).',
  },
];

// Ref to the type-specific form component, set by the parent via scoped slot
const typeFormRef = ref<TypeFormExposed | null>(null);

// The shell listens for this event from StaticImageForm to toggle refresh interval visibility
const childShowRefreshInterval = ref(true);

const showRefreshInterval = computed(() => {
  if (props.widgetType === 'static_text') return false;
  if (props.widgetType === 'static_image' && !childShowRefreshInterval.value) return false;
  return true;
});

// Label of the currently selected conversion mode, shown in the collapsed
// section's summary so users see the choice without expanding.
const conversionLabel = computed(
  () => conversionOptions.find((o) => o.value === conversionMode.value)?.label ?? conversionMode.value,
);

function onUpdateShowRefreshInterval(show: boolean) {
  childShowRefreshInterval.value = show;
}

function setTypeFormRef(el: unknown) {
  typeFormRef.value = el as TypeFormExposed | null;
}

async function handleSubmit() {
  error.value = '';
  saved.value = false;
  submitting.value = true;
  try {
    const typeConfig = typeFormRef.value?.buildConfig() ?? {};
    const config: Record<string, unknown> = {
      conversionMode: conversionMode.value,
      ...typeConfig,
    };
    if (conversionMode.value === 'threshold') {
      config.thresholdValue = thresholdValue.value;
    }

    const payload: Record<string, unknown> = {
      name: name.value.trim(),
      type: props.widgetType,
      config,
    };
    if (showRefreshInterval.value) {
      payload.refreshIntervalMinutes = refreshIntervalMinutes.value;
    }

    await updateWidget(props.widgetId, payload);

    saved.value = true;
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to update widget (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}

function buildFullConfig(): Record<string, unknown> {
  const typeConfig = typeFormRef.value?.buildConfig() ?? {};
  const config: Record<string, unknown> = {
    conversionMode: conversionMode.value,
    ...typeConfig,
  };
  if (conversionMode.value === 'threshold') {
    config.thresholdValue = thresholdValue.value;
  }
  return config;
}

defineExpose({ typeFormRef, setTypeFormRef, buildFullConfig });
</script>

<template>
  <form @submit.prevent="handleSubmit">
    <div v-if="error" class="error-msg" data-testid="shell-error">{{ error }}</div>

    <div class="form-group">
      <label for="widget-name">Name</label>
      <input id="widget-name" v-model="name" type="text" required data-testid="widget-name" />
    </div>

    <div v-if="showRefreshInterval" class="form-group">
      <label for="widget-refresh">Refresh Interval (minutes, 15–1440)</label>
      <AppSlider
        v-model="refreshIntervalMinutes"
        :min="15"
        :max="1440"
        :step="15"
        aria-label="Refresh interval in minutes"
        data-testid="widget-refresh"
      />
    </div>
    <div v-else class="form-group">
      <p class="info-text">
        Static widgets don't need periodic refreshes. The content is updated only when you save.
      </p>
    </div>

    <AppCollapsible
      title="Grayscale Conversion"
      :hint="conversionLabel"
      data-testid="widget-conversion-collapsible"
    >
      <p class="help-text">Choose how colors and grays are converted for the display.</p>
      <AppRadioGroup
        v-model="conversionMode"
        :options="conversionOptions"
        columns
        aria-label="Grayscale Conversion Method"
        data-testid="widget-conversion-mode"
      />

      <div v-if="conversionMode === 'threshold'" class="form-group threshold-group">
        <label for="widget-threshold">Brightness Cutoff (0–255)</label>
        <p class="help-text">
          Pixels brighter than this value turn white; darker ones turn black. Default 128 is a
          balanced midpoint.
        </p>
        <AppSlider
          v-model="thresholdValue"
          :min="0"
          :max="255"
          :step="1"
          aria-label="Brightness cutoff"
          data-testid="widget-threshold-value"
        />
      </div>
    </AppCollapsible>
    <!-- Type-specific form slot -->
    <slot
      :set-type-form-ref="setTypeFormRef"
      :on-update-show-refresh-interval="onUpdateShowRefreshInterval"
    />

    <div class="actions form-actions">
      <button type="submit" class="btn" :disabled="submitting" data-testid="widget-save">
        {{ submitting ? 'Saving...' : 'Save Changes' }}
      </button>
      <button type="button" class="btn btn-secondary" @click="router.push('/widgets')">
        Cancel
      </button>
      <button
        type="button"
        class="btn btn-secondary"
        data-testid="widget-clone-btn"
        @click="$emit('clone')"
      >
        Clone
      </button>
      <button
        type="button"
        class="btn btn-danger"
        data-testid="widget-delete-btn"
        @click="$emit('delete')"
      >
        Delete
      </button>
      <span v-if="saved" class="success-msg" data-testid="shell-saved">Changes saved.</span>
    </div>
  </form>
</template>

<style scoped>
.info-text {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  font-style: italic;
}

.help-text {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 var(--space-2);
}

.form-actions {
  margin-top: var(--space-4);
}

.threshold-group {
  margin-top: var(--space-3);
}

.success-msg {
  display: inline-block;
  color: var(--color-badge-ok-text);
  background: var(--color-badge-ok-bg);
  border: 1px solid var(--color-success);
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3);
  margin-left: var(--space-2);
  font-size: var(--font-sm);
  vertical-align: middle;
}
</style>
