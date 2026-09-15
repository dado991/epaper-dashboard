<script setup lang="ts">
import { ref } from 'vue';
import { AppSelect } from '../controls';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const weatherProvider = ref<'openweathermap' | 'metno'>(
  (props.initialConfig.provider as 'openweathermap' | 'metno') || 'openweathermap',
);
const weatherLat = ref(props.initialConfig.lat != null ? String(props.initialConfig.lat) : '');
const weatherLon = ref(props.initialConfig.lon != null ? String(props.initialConfig.lon) : '');
const weatherApiKey = ref((props.initialConfig.apiKey as string) || '');

// Provider → AppSelect (design §4). The value stays the provider string union
// so the emitted config is contract-valid.
const providerOptions: { value: 'openweathermap' | 'metno'; label: string }[] = [
  { value: 'openweathermap', label: 'OpenWeatherMap' },
  { value: 'metno', label: 'MET Norway' },
];

function buildConfig(): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    provider: weatherProvider.value,
    lat: parseFloat(weatherLat.value),
    lon: parseFloat(weatherLon.value),
  };
  if (weatherProvider.value === 'openweathermap') {
    cfg.apiKey = weatherApiKey.value;
  }
  return cfg;
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="weather-form">
    <!--
      Two-column setting group on widescreen (design §7): provider is a single
      full-width control; the latitude/longitude pair sits two-per-row ≥768px
      and stacks below. The value/enum contract of every control is unchanged.
    -->
    <div class="form-grid">
      <div class="form-group form-grid__full">
        <label id="cfg-weather-provider-label">Provider</label>
        <AppSelect
          v-model="weatherProvider"
          :options="providerOptions"
          data-testid="widget-cfg-weather-provider"
        />
      </div>

      <div class="form-group">
        <label for="cfg-weather-lat">Latitude</label>
        <input
          id="cfg-weather-lat"
          v-model="weatherLat"
          type="text"
          data-testid="widget-cfg-weather-lat"
        />
      </div>

      <div class="form-group">
        <label for="cfg-weather-lon">Longitude</label>
        <input
          id="cfg-weather-lon"
          v-model="weatherLon"
          type="text"
          data-testid="widget-cfg-weather-lon"
        />
      </div>
    </div>

    <div v-if="weatherProvider === 'openweathermap'" class="form-group">
      <label for="cfg-weather-key">API Key</label>
      <input
        id="cfg-weather-key"
        v-model="weatherApiKey"
        type="text"
        data-testid="widget-cfg-weather-key"
      />
    </div>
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
</style>
