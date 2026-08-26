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
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
  font-family: inherit;
}
</style>
