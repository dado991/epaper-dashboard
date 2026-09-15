<script setup lang="ts">
import { ref } from 'vue';
import { AppSelect, AppRadioGroup } from '../controls';
import type { RadioOption } from '../controls/AppRadioGroup.vue';

type ForecastRange = 'none' | 'today' | '3day' | '5day';
type DetailDensity = 'compact' | 'normal' | 'detailed';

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

// Backward-compatible defaults: widgets saved before these options existed
// render as a full 5-day strip at normal density.
const forecastRange = ref<ForecastRange>(
  (props.initialConfig.forecastRange as ForecastRange) || '5day',
);
const detailDensity = ref<DetailDensity>(
  (props.initialConfig.detailDensity as DetailDensity) || 'normal',
);

// Provider → AppSelect (design §4). The value stays the provider string union
// so the emitted config is contract-valid.
const providerOptions: { value: 'openweathermap' | 'metno'; label: string }[] = [
  { value: 'openweathermap', label: 'OpenWeatherMap' },
  { value: 'metno', label: 'MET Norway' },
];

const forecastRangeOptions: { value: ForecastRange; label: string }[] = [
  { value: 'none', label: 'Current only' },
  { value: 'today', label: 'Today' },
  { value: '3day', label: '3-day forecast' },
  { value: '5day', label: '5-day forecast' },
];

const detailDensityOptions: RadioOption<DetailDensity>[] = [
  {
    value: 'compact',
    label: 'Compact',
    description: 'Large temperature and icon only. Best for small slots.',
  },
  {
    value: 'normal',
    label: 'Normal',
    description: 'Current conditions plus a feels-like / humidity / wind line.',
  },
  {
    value: 'detailed',
    label: 'More data',
    description: 'Adds the weekday to each forecast day and expands the metrics row.',
  },
];

function buildConfig(): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    provider: weatherProvider.value,
    lat: parseFloat(weatherLat.value),
    lon: parseFloat(weatherLon.value),
    forecastRange: forecastRange.value,
    detailDensity: detailDensity.value,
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

    <div class="form-group">
      <label id="cfg-weather-range-label">Forecast Range</label>
      <p class="help-text">How many days of forecast to show below the current conditions.</p>
      <AppSelect
        v-model="forecastRange"
        :options="forecastRangeOptions"
        data-testid="widget-cfg-weather-range"
      />
    </div>

    <div class="form-group">
      <label id="cfg-weather-density-label">Detail Density</label>
      <p class="help-text">How much information each part of the widget shows.</p>
      <AppRadioGroup
        v-model="detailDensity"
        :options="detailDensityOptions"
        columns
        aria-label="Detail Density"
        data-testid="widget-cfg-weather-density"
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

.help-text {
  margin: var(--space-1) 0 var(--space-2);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}
</style>
