<script setup lang="ts">
import { ref, computed } from 'vue';
import { useRouter } from 'vue-router';
import { updateWidget, ApiError, type WidgetDataSource } from '../../api';
import { AppRadioGroup, AppSlider, AppCollapsible } from '../controls';
import type { RadioOption } from '../controls/AppRadioGroup.vue';

export interface TypeFormExposed {
  buildConfig(): Record<string, unknown>;
}

const props = defineProps<{
  widgetId: number;
  widgetType: string;
  initialName: string;
  initialMinFetchIntervalMinutes: number;
  initialConversionMode: string;
  initialThresholdValue: number;
  /**
   * Backend classification (the single source of truth). Only `'remote'`
   * widgets fetch data on a schedule, so the minimum-fetch-interval field is
   * shown for them alone — `'static'` and `'computed'` widgets hide it (Req 2.5).
   */
  dataSource: WidgetDataSource;
  /**
   * Whether this widget's backing API enforces a daily request quota (e.g.
   * OpenWeatherMap weather, finance). When true a quota warning is shown next to
   * the minimum-fetch-interval field (Req 3.7).
   */
  dailyQuota?: boolean;
}>();

// Clone/Delete act on the whole widget, so the shell delegates them to the
// parent (WidgetEdit) which owns the API calls + navigation.
defineEmits<{ clone: []; delete: [] }>();

const router = useRouter();

const name = ref(props.initialName);
const minFetchIntervalMinutes = ref(props.initialMinFetchIntervalMinutes);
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

// StaticImageForm emits this so the shell can react to a live url/upload switch
// before the widget is saved (the saved `dataSource` lags the in-form choice).
const childShowFetchInterval = ref(true);

// The minimum fetch interval only applies to remote widgets. Static
// (config-only) and computed (in-memory, no network) widgets never fetch on a
// schedule, so the field is hidden for them (Req 2.5). `dataSource` is the
// backend's single source of truth; the child toggle only narrows further for
// static_image's in-form url/upload switch (which can flip remote → static
// before save).
const showFetchInterval = computed(() => {
  if (props.dataSource !== 'remote') return false;
  if (props.widgetType === 'static_image' && !childShowFetchInterval.value) return false;
  return true;
});

// Quota warning (Req 3.7): remote widgets whose backing API enforces a daily
// request quota (e.g. OpenWeatherMap weather, finance) show the approximate
// maximum calls/day for the selected interval. At 0 ("No limit") the widget
// fetches on every render, which can exhaust the quota.
const showQuotaWarning = computed(() => showFetchInterval.value && props.dailyQuota === true);

const quotaWarningText = computed(() => {
  const m = minFetchIntervalMinutes.value;
  if (m <= 0) {
    return 'This API enforces a daily request quota. At "No limit" the widget fetches on every render, which can exhaust the quota.';
  }
  const callsPerDay = Math.floor(1440 / m);
  return `This API enforces a daily request quota. ≈ ${callsPerDay} calls/day at this interval.`;
});

// Label of the currently selected conversion mode, shown in the collapsed
// section's summary so users see the choice without expanding.
const conversionLabel = computed(
  () =>
    conversionOptions.find((o) => o.value === conversionMode.value)?.label ?? conversionMode.value,
);

function onUpdateShowRefreshInterval(show: boolean) {
  childShowFetchInterval.value = show;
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
    if (showFetchInterval.value) {
      payload.minFetchIntervalMinutes = minFetchIntervalMinutes.value;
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

    <div v-if="showFetchInterval" class="form-group">
      <label for="widget-refresh">Minimum fetch interval (minutes, 0–1440)</label>
      <p class="help-text">
        Smallest time between provider fetches.
        <strong>0 = No limit</strong> (fetches on every render).
      </p>
      <AppSlider
        v-model="minFetchIntervalMinutes"
        :min="0"
        :max="1440"
        :step="15"
        aria-label="Minimum fetch interval in minutes"
        data-testid="widget-refresh"
      />
      <p class="interval-value" data-testid="widget-refresh-value">
        {{ minFetchIntervalMinutes === 0 ? 'No limit' : `Min ${minFetchIntervalMinutes} min` }}
      </p>
      <p v-if="showQuotaWarning" class="quota-warning" data-testid="widget-quota-warning">
        &#x26A0;&#xFE0F; {{ quotaWarningText }}
      </p>
    </div>
    <div v-else class="form-group">
      <p class="info-text">
        This widget doesn't fetch data on a schedule. Its content is computed at render time or
        updated only when you save.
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

.interval-value {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 0;
}

.quota-warning {
  color: var(--color-badge-error-text, #b02a37);
  background: var(--color-badge-error-bg, #fdecea);
  border-radius: var(--radius-md);
  padding: var(--space-2) var(--space-3);
  margin-top: var(--space-2);
  font-size: var(--font-sm);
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
