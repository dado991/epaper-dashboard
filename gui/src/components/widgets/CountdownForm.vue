<script setup lang="ts">
import { onMounted, ref } from 'vue';
// v14 exposes VueDatePicker as a named export in its type definitions
// (there is no default export in the .d.ts), so import it by name.
import { VueDatePicker } from '@vuepic/vue-datepicker';
import '@vuepic/vue-datepicker/dist/main.css';
import { enUS, it } from 'date-fns/locale';
import TypographyControls from '../TypographyControls.vue';
import type { TypographyConfig } from '../TypographyControls.vue';
import { getSettings } from '../../api';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

// Parse the existing canonical targetDate (e.g. "2025-12-31T23:59:00") into a
// Date object for the picker. Tolerant of empty/invalid values -> null.
const rawTargetDate = (props.initialConfig.targetDate as string) || '';
const targetDateObj = ref<Date | null>(null);
if (rawTargetDate) {
  const parsed = new Date(rawTargetDate);
  targetDateObj.value = isNaN(parsed.getTime()) ? null : parsed;
}

const countdownLabel = ref((props.initialConfig.label as string) || '');

const typography = ref<TypographyConfig>({
  fontFamily: (props.initialConfig.fontFamily as string) || 'System Default',
  fontSize: (props.initialConfig.fontSize as number) || 16,
  fontWeight: (props.initialConfig.fontWeight as 'normal' | 'bold') || 'normal',
  textAlign: (props.initialConfig.textAlign as 'left' | 'center' | 'right') || 'left',
  textColor: (props.initialConfig.textColor as string) || '#000000',
});

// The input/display format is fixed to DD/MM/YYYY with a 24-hour clock and no
// seconds — this never changes regardless of the app locale. Only the calendar
// label language (month/day names) follows the global `locale` setting below.
const pickerLocale = ref(enUS);

onMounted(async () => {
  try {
    const settings = await getSettings();
    pickerLocale.value = settings.locale === 'it' ? it : enUS;
  } catch {
    // Silently keep the enUS default — a settings load failure must not break
    // the widget config form.
  }
});

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

function buildConfig(): Record<string, unknown> {
  // Emit the canonical local datetime string "YYYY-MM-DDTHH:mm:00" (NOT UTC),
  // matching the previously stored format. Empty when no date is selected.
  let targetDate = '';
  const d = targetDateObj.value;
  if (d) {
    targetDate =
      `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      `T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
  }
  return {
    targetDate,
    label: countdownLabel.value,
    ...typography.value,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="countdown-form">
    <div class="form-group">
      <label for="cfg-countdown-date">Target Date &amp; Time</label>
      <VueDatePicker
        id="cfg-countdown-date"
        v-model="targetDateObj"
        :formats="{ input: 'dd/MM/yyyy HH:mm' }"
        :time-config="{ is24: true, enableSeconds: false }"
        :locale="pickerLocale"
        text-input
        auto-apply
        :clearable="false"
        data-testid="widget-cfg-countdown-date"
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

.countdown-form :deep(.dp__main) {
  width: 100%;
}
</style>
