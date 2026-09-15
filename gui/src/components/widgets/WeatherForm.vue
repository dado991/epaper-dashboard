<script setup lang="ts">
import { ref, computed } from 'vue';
import { AppSelect, AppRadioGroup, AppSwitch } from '../controls';
import type { RadioOption } from '../controls/AppRadioGroup.vue';
import { geocodeCity, ApiError, type GeocodeResult } from '../../api';

type ForecastRange = 'none' | 'today' | '3day' | '5day';
type DetailDensity = 'compact' | 'normal' | 'detailed';
type LayoutStyle = 'standard' | 'detailed-panel';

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

// ── City search → lat/lon (via backend Nominatim proxy) ─────────────────────
const citySearch = ref('');
const searching = ref(false);
const searchError = ref('');
const searchResults = ref<GeocodeResult[]>([]);
const searchExpanded = ref(false);

async function handleCitySearch() {
  const q = citySearch.value.trim();
  searchError.value = '';
  searchResults.value = [];
  searchExpanded.value = false;
  if (q.length < 2) {
    searchError.value = 'Enter at least 2 characters.';
    return;
  }
  searching.value = true;
  try {
    const { results } = await geocodeCity(q);
    if (results.length === 0) {
      searchError.value = 'No matching places found.';
      return;
    }
    searchResults.value = results;
    searchExpanded.value = true;
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      searchError.value = body?.error ?? `Search failed (${err.status})`;
    } else {
      searchError.value = 'Search failed. Check your connection and try again.';
    }
  } finally {
    searching.value = false;
  }
}

function selectResult(r: GeocodeResult) {
  // Round to 4 decimals (~11m) — plenty for a weather location.
  weatherLat.value = String(Math.round(r.lat * 10000) / 10000);
  weatherLon.value = String(Math.round(r.lon * 10000) / 10000);
  searchExpanded.value = false;
  searchResults.value = [];
  citySearch.value = r.displayName;
  // Prefill the location label with a short name (first comma-separated part)
  // so MET Norway widgets — which get no place name from the API — have one.
  if (!locationName.value.trim()) {
    locationName.value = r.displayName.split(',')[0]?.trim() ?? r.displayName;
  }
}

// Backward-compatible defaults: widgets saved before these options existed
// render as a full 5-day strip at normal density.
const forecastRange = ref<ForecastRange>(
  (props.initialConfig.forecastRange as ForecastRange) || '5day',
);
const detailDensity = ref<DetailDensity>(
  (props.initialConfig.detailDensity as DetailDensity) || 'normal',
);

// ── Phase A design sections (all default off for backward compatibility) ────
const layoutStyle = ref<LayoutStyle>(
  (props.initialConfig.layoutStyle as LayoutStyle) || 'standard',
);
const showLocationName = ref<boolean>(Boolean(props.initialConfig.showLocationName));
const locationName = ref<string>((props.initialConfig.locationName as string) || '');
const showSunTimes = ref<boolean>(Boolean(props.initialConfig.showSunTimes));
const showPressure = ref<boolean>(Boolean(props.initialConfig.showPressure));
const showWindCompass = ref<boolean>(Boolean(props.initialConfig.showWindCompass));
const showTempGraph = ref<boolean>(Boolean(props.initialConfig.showTempGraph));

const isMetno = computed(() => weatherProvider.value === 'metno');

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

const layoutStyleOptions: { value: LayoutStyle; label: string }[] = [
  { value: 'standard', label: 'Standard (column)' },
  { value: 'detailed-panel', label: 'Detailed panel (large slots)' },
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
    layoutStyle: layoutStyle.value,
    showLocationName: showLocationName.value,
    showSunTimes: showSunTimes.value,
    showPressure: showPressure.value,
    showWindCompass: showWindCompass.value,
    showTempGraph: showTempGraph.value,
  };
  const name = locationName.value.trim();
  if (name) {
    cfg.locationName = name;
  }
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
      <label for="cfg-weather-city">Find by City</label>
      <p class="help-text">
        Search a city name to fill latitude/longitude automatically. Powered by
        OpenStreetMap Nominatim.
      </p>
      <div class="city-search">
        <input
          id="cfg-weather-city"
          v-model="citySearch"
          type="text"
          placeholder="e.g. Raleigh, North Carolina"
          data-testid="widget-cfg-weather-city"
          @keydown.enter.prevent="handleCitySearch"
        />
        <button
          type="button"
          class="city-search__btn"
          :disabled="searching"
          data-testid="widget-cfg-weather-city-search"
          @click="handleCitySearch"
        >
          {{ searching ? 'Searching…' : 'Search' }}
        </button>
      </div>

      <p v-if="searchError" class="search-error" data-testid="widget-cfg-weather-city-error">
        {{ searchError }}
      </p>

      <ul
        v-if="searchExpanded && searchResults.length > 0"
        class="city-results"
        data-testid="widget-cfg-weather-city-results"
      >
        <li v-for="(r, i) in searchResults" :key="i">
          <button type="button" class="city-result" @click="selectResult(r)">
            <span class="city-result__name">{{ r.displayName }}</span>
            <span class="city-result__coords">{{ r.lat.toFixed(4) }}, {{ r.lon.toFixed(4) }}</span>
          </button>
        </li>
      </ul>
    </div>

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

    <div class="form-group">
      <label id="cfg-weather-layout-label">Layout</label>
      <p class="help-text">
        The detailed panel spreads metrics, a wind compass and a trend graph across
        the slot. It is intended for large slots (half or full screen) and looks
        cramped in a small quarter-slot.
      </p>
      <AppSelect
        v-model="layoutStyle"
        :options="layoutStyleOptions"
        data-testid="widget-cfg-weather-layout"
      />
    </div>

    <div class="form-group">
      <label>Display Sections</label>
      <p class="help-text">Enable extra sections. Each hides automatically when its data isn't available.</p>

      <div class="section-toggles">
        <AppSwitch
          v-model="showLocationName"
          label="Location name + date"
          data-testid="widget-cfg-weather-show-location"
        />
        <AppSwitch
          v-model="showSunTimes"
          label="Sunrise / sunset"
          data-testid="widget-cfg-weather-show-suntimes"
        />
        <AppSwitch
          v-model="showPressure"
          label="Pressure"
          data-testid="widget-cfg-weather-show-pressure"
        />
        <AppSwitch
          v-model="showWindCompass"
          label="Wind compass"
          data-testid="widget-cfg-weather-show-compass"
        />
        <AppSwitch
          v-model="showTempGraph"
          label="Temperature trend graph"
          data-testid="widget-cfg-weather-show-graph"
        />
      </div>
    </div>

    <div v-if="showLocationName" class="form-group">
      <label for="cfg-weather-location">Location Label</label>
      <p class="help-text">
        <template v-if="isMetno">
          MET Norway doesn't return a place name, so set one here (the city search
          fills it in for you).
        </template>
        <template v-else>
          Optional. Leave blank to use the name OpenWeatherMap returns; set a value
          to override it.
        </template>
      </p>
      <input
        id="cfg-weather-location"
        v-model="locationName"
        type="text"
        placeholder="e.g. Raleigh"
        data-testid="widget-cfg-weather-location"
      />
    </div>

    <p class="provider-note" data-testid="widget-cfg-weather-provider-note">
      <template v-if="isMetno">
        <strong>MET Norway supplies:</strong> current conditions, humidity, wind,
        pressure and the daily forecast. It does <strong>not</strong> supply a
        location name or sunrise/sunset (those sections stay hidden).
      </template>
      <template v-else>
        <strong>OpenWeatherMap supplies:</strong> current conditions, humidity, wind,
        pressure, sunrise/sunset, a location name and the daily forecast. UV index and
        visibility aren't available on this API tier.
      </template>
    </p>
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

.city-search {
  display: flex;
  gap: var(--space-2);
}

.city-search input[type='text'] {
  flex: 1;
}

.city-search__btn {
  min-height: var(--touch-min);
  padding: 0 var(--space-3);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
  cursor: pointer;
  white-space: nowrap;
}

.city-search__btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.search-error {
  margin-top: var(--space-2);
  color: var(--color-danger, #b00020);
  font-size: var(--font-sm);
}

.city-results {
  margin-top: var(--space-2);
  list-style: none;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.city-result {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2);
  text-align: left;
  color: var(--color-text);
  background: var(--color-surface);
  border: none;
  border-bottom: 1px solid var(--color-border);
  cursor: pointer;
}

.city-results li:last-child .city-result {
  border-bottom: none;
}

.city-result:hover {
  background: var(--color-surface-hover, rgba(0, 0, 0, 0.04));
}

.city-result__coords {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

.section-toggles {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.provider-note {
  margin-top: var(--space-3);
  padding: var(--space-2);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}
</style>
