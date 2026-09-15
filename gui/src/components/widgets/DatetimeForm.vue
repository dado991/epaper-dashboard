<script setup lang="ts">
import { ref } from 'vue';
import TypographyControls from '../TypographyControls.vue';
import type { TypographyConfig } from '../TypographyControls.vue';
import { AppSelect } from '../controls';

const FORMAT_PRESETS = [
  { label: 'Time only (HH:mm)', value: 'HH:mm' },
  { label: 'Time with seconds (HH:mm:ss)', value: 'HH:mm:ss' },
  { label: 'Date short (DD/MM/YYYY)', value: 'DD/MM/YYYY' },
  { label: 'Date long (D MMMM YYYY)', value: 'D MMMM YYYY' },
  { label: 'Date and time (DD/MM/YYYY HH:mm)', value: 'DD/MM/YYYY HH:mm' },
  { label: 'ISO date (YYYY-MM-DD)', value: 'YYYY-MM-DD' },
  { label: 'US format (MM/DD/YYYY h:mm A)', value: 'MM/DD/YYYY h:mm A' },
  { label: 'Custom...', value: '__custom__' },
];

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

// Resolve the initial format pattern (support legacy 'format' key as well)
const initialPattern =
  (props.initialConfig.formatPattern as string) ||
  (props.initialConfig.format as string) ||
  'HH:mm';

// Determine if the initial pattern matches a preset
const matchingPreset = FORMAT_PRESETS.find(
  (p) => p.value === initialPattern && p.value !== '__custom__',
);

const formatPattern = ref(initialPattern);
const selectedPreset = ref(matchingPreset ? initialPattern : '__custom__');
const useCustomPattern = ref(!matchingPreset);

// AppSelect options — value stays the dayjs format string (or the '__custom__'
// sentinel), preserving the previous <select> value contract.
const presetOptions = FORMAT_PRESETS.map((p) => ({ value: p.value, label: p.label }));

const typography = ref<TypographyConfig>({
  fontFamily: (props.initialConfig.fontFamily as string) || 'System Default',
  fontSize: (props.initialConfig.fontSize as number) || 16,
  fontWeight: (props.initialConfig.fontWeight as 'normal' | 'bold') || 'normal',
  textAlign: (props.initialConfig.textAlign as 'left' | 'center' | 'right') || 'left',
  textColor: (props.initialConfig.textColor as string) || '#000000',
});

// Called with the newly-selected preset value. The AppSelect v-model has
// already written `selectedPreset`, but we take the value explicitly so we
// never depend on listener ordering.
function onPresetChange(value: string = selectedPreset.value) {
  if (value === '__custom__') {
    useCustomPattern.value = true;
  } else {
    useCustomPattern.value = false;
    formatPattern.value = value;
  }
}

function buildConfig(): Record<string, unknown> {
  return {
    formatPattern: formatPattern.value,
    ...typography.value,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="datetime-form">
    <div class="form-group">
      <label id="cfg-datetime-format-label">Format Pattern</label>
      <AppSelect
        v-model="selectedPreset"
        :options="presetOptions"
        data-testid="widget-cfg-datetime-format"
        @update:model-value="onPresetChange"
      />
    </div>

    <div v-if="useCustomPattern" class="form-group">
      <label for="cfg-datetime-custom">Custom Pattern (dayjs format)</label>
      <input
        id="cfg-datetime-custom"
        v-model="formatPattern"
        type="text"
        placeholder="e.g. dddd, D MMMM YYYY"
        data-testid="widget-cfg-datetime-custom"
      />
      <small>Uses dayjs format tokens: YYYY, MM, DD, HH, mm, ss, etc.</small>
    </div>

    <TypographyControls v-model="typography" />
  </div>
</template>

<style scoped>
input[type='text'] {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
}

small {
  display: block;
  margin-top: var(--space-1);
  color: var(--color-text-muted);
}
</style>
