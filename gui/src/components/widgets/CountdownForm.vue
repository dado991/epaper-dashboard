<script setup lang="ts">
import { ref } from 'vue';
import TypographyControls from '../TypographyControls.vue';
import type { TypographyConfig } from '../TypographyControls.vue';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

// Parse targetDate into separate date and time parts
const targetDate = (props.initialConfig.targetDate as string) || '';
let initialDate = '';
let initialTime = '00:00';
if (targetDate.includes('T')) {
  initialDate = targetDate.split('T')[0];
  const timePart = targetDate.split('T')[1];
  initialTime = timePart ? timePart.slice(0, 5) : '00:00';
} else {
  initialDate = targetDate;
}

const countdownDate = ref(initialDate);
const countdownTime = ref(initialTime);
const countdownLabel = ref((props.initialConfig.label as string) || '');

const typography = ref<TypographyConfig>({
  fontFamily: (props.initialConfig.fontFamily as string) || 'System Default',
  fontSize: (props.initialConfig.fontSize as number) || 16,
  fontWeight: (props.initialConfig.fontWeight as 'normal' | 'bold') || 'normal',
  textAlign: (props.initialConfig.textAlign as 'left' | 'center' | 'right') || 'left',
  textColor: (props.initialConfig.textColor as string) || '#000000',
});

function buildConfig(): Record<string, unknown> {
  return {
    targetDate: `${countdownDate.value}T${countdownTime.value || '00:00'}:00`,
    label: countdownLabel.value,
    ...typography.value,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="countdown-form">
    <div class="form-group">
      <label for="cfg-countdown-date">Target Date</label>
      <input
        id="cfg-countdown-date"
        v-model="countdownDate"
        type="date"
        data-testid="widget-cfg-countdown-date"
      />
    </div>

    <div class="form-group">
      <label for="cfg-countdown-time">Target Time (optional, defaults to midnight)</label>
      <input
        id="cfg-countdown-time"
        v-model="countdownTime"
        type="time"
        data-testid="widget-cfg-countdown-time"
      />
    </div>

    <div class="form-group">
      <label for="cfg-countdown-label">Label (optional)</label>
      <input
        id="cfg-countdown-label"
        v-model="countdownLabel"
        type="text"
        data-testid="widget-cfg-countdown-label"
      />
    </div>

    <TypographyControls v-model="typography" />
  </div>
</template>

<style scoped>
input[type='date'],
input[type='time'],
input[type='text'] {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
}
</style>
