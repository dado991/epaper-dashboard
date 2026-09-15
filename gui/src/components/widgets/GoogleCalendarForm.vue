<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const icsUrl = ref((props.initialConfig.icsUrl as string) || '');

function buildConfig(): Record<string, unknown> {
  return {
    icsUrl: icsUrl.value,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="google-calendar-form">
    <div class="form-group">
      <label for="cfg-ics-url">Private iCal (.ics) URL</label>
      <input
        id="cfg-ics-url"
        v-model="icsUrl"
        type="url"
        data-testid="widget-cfg-ics-url"
        placeholder="https://calendar.google.com/calendar/ical/..."
      />
    </div>
  </div>
</template>

<style scoped>
input[type='url'] {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
  font-family: inherit;
}
</style>
