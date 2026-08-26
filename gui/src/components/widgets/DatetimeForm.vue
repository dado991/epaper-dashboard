<script setup lang="ts">
import { ref } from 'vue';
import TypographyControls from '../TypographyControls.vue';
import type { TypographyConfig } from '../TypographyControls.vue';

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

const typography = ref<TypographyConfig>({
  fontFamily: (props.initialConfig.fontFamily as string) || 'System Default',
  fontSize: (props.initialConfig.fontSize as number) || 16,
  fontWeight: (props.initialConfig.fontWeight as 'normal' | 'bold') || 'normal',
  textAlign: (props.initialConfig.textAlign as 'left' | 'center' | 'right') || 'left',
  textColor: (props.initialConfig.textColor as string) || '#000000',
});

function onPresetChange() {
  if (selectedPreset.value === '__custom__') {
    useCustomPattern.value = true;
  } else {
    useCustomPattern.value = false;
    formatPattern.value = selectedPreset.value;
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
      <label for="cfg-datetime-format">Format Pattern</label>
      <select
        id="cfg-datetime-format"
        v-model="selectedPreset"
        data-testid="widget-cfg-datetime-format"
        @change="onPresetChange"
      >
        <option v-for="p in FORMAT_PRESETS" :key="p.value" :value="p.value">
          {{ p.label }}
        </option>
      </select>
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
small {
  display: block;
  margin-top: 0.25rem;
  color: #666;
}
</style>
