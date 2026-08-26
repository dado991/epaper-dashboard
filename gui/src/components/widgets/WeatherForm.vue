<script setup lang="ts">
import { ref } from 'vue';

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
    <div class="form-group">
      <label for="cfg-weather-provider">Provider</label>
      <select
        id="cfg-weather-provider"
        v-model="weatherProvider"
        data-testid="widget-cfg-weather-provider"
      >
        <option value="openweathermap">OpenWeatherMap</option>
        <option value="metno">MET Norway</option>
      </select>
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
select,
input[type='text'] {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
}
</style>
