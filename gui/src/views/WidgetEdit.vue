<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getWidget, updateWidget, ApiError } from '../api';

const route = useRoute();
const router = useRouter();
const widgetId = Number(route.params.id);

const name = ref('');
const type = ref('static_text');
const refreshIntervalMinutes = ref(180);
const conversionMode = ref('threshold');
const thresholdValue = ref(128);
const error = ref('');
const submitting = ref(false);
const loading = ref(true);

// Type-specific config fields
const staticText = ref('');
const staticImageUrl = ref('');
const datetimeFormat = ref('HH:mm');
const countdownTargetDate = ref('');
const countdownLabel = ref('');
const calendarIcsUrl = ref('');
const immichServerUrl = ref('');
const immichApiKey = ref('');
const immichSource = ref<'memories' | 'album'>('memories');
const immichAlbumId = ref('');
const weatherProvider = ref<'openweathermap' | 'metno'>('openweathermap');
const weatherLat = ref('');
const weatherLon = ref('');
const weatherApiKey = ref('');

const WIDGET_TYPES = [
  { value: 'static_text', label: 'Static Text' },
  { value: 'static_image', label: 'Static Image' },
  { value: 'datetime', label: 'Date/Time' },
  { value: 'countdown', label: 'Countdown' },
  { value: 'google_calendar', label: 'Google Calendar' },
  { value: 'immich', label: 'Immich' },
  { value: 'weather', label: 'Weather' },
];

function loadConfig(cfg: Record<string, unknown>) {
  conversionMode.value = (cfg.conversionMode as string) || 'threshold';
  thresholdValue.value = (cfg.thresholdValue as number) || 128;

  switch (type.value) {
    case 'static_text':
      staticText.value = (cfg.text as string) || '';
      break;
    case 'static_image':
      staticImageUrl.value = (cfg.imageUrl as string) || '';
      break;
    case 'datetime':
      datetimeFormat.value = (cfg.format as string) || 'HH:mm';
      break;
    case 'countdown':
      countdownTargetDate.value = (cfg.targetDate as string) || '';
      countdownLabel.value = (cfg.label as string) || '';
      break;
    case 'google_calendar':
      calendarIcsUrl.value = (cfg.icsUrl as string) || '';
      break;
    case 'immich':
      immichServerUrl.value = (cfg.serverUrl as string) || '';
      immichApiKey.value = (cfg.apiKey as string) || '';
      immichSource.value = (cfg.source as 'memories' | 'album') || 'memories';
      immichAlbumId.value = (cfg.albumId as string) || '';
      break;
    case 'weather':
      weatherProvider.value = (cfg.provider as 'openweathermap' | 'metno') || 'openweathermap';
      weatherLat.value = cfg.lat != null ? String(cfg.lat) : '';
      weatherLon.value = cfg.lon != null ? String(cfg.lon) : '';
      weatherApiKey.value = (cfg.apiKey as string) || '';
      break;
  }
}

function buildConfig(): Record<string, unknown> {
  const cfg: Record<string, unknown> = { conversionMode: conversionMode.value };
  if (conversionMode.value === 'threshold') {
    cfg.thresholdValue = thresholdValue.value;
  }

  switch (type.value) {
    case 'static_text':
      cfg.text = staticText.value;
      break;
    case 'static_image':
      cfg.imageUrl = staticImageUrl.value;
      break;
    case 'datetime':
      cfg.format = datetimeFormat.value;
      break;
    case 'countdown':
      cfg.targetDate = countdownTargetDate.value;
      cfg.label = countdownLabel.value;
      break;
    case 'google_calendar':
      cfg.icsUrl = calendarIcsUrl.value;
      break;
    case 'immich':
      cfg.serverUrl = immichServerUrl.value;
      cfg.apiKey = immichApiKey.value;
      cfg.source = immichSource.value;
      if (immichSource.value === 'album') {
        cfg.albumId = immichAlbumId.value;
      }
      break;
    case 'weather':
      cfg.provider = weatherProvider.value;
      cfg.lat = parseFloat(weatherLat.value);
      cfg.lon = parseFloat(weatherLon.value);
      if (weatherProvider.value === 'openweathermap') {
        cfg.apiKey = weatherApiKey.value;
      }
      break;
  }
  return cfg;
}

onMounted(async () => {
  try {
    const widget = await getWidget(widgetId);
    name.value = widget.name;
    type.value = widget.type;
    refreshIntervalMinutes.value = widget.refreshIntervalMinutes;
    const cfg = typeof widget.config === 'string' ? JSON.parse(widget.config) : widget.config;
    loadConfig(cfg || {});
  } catch {
    error.value = 'Failed to load widget';
  } finally {
    loading.value = false;
  }
});

async function handleSubmit() {
  error.value = '';
  submitting.value = true;
  try {
    await updateWidget(widgetId, {
      name: name.value.trim(),
      type: type.value,
      config: buildConfig(),
      refreshIntervalMinutes: refreshIntervalMinutes.value,
    });
    await router.push('/widgets');
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to update widget (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="container">
    <div style="display: flex; justify-content: space-between; align-items: center">
      <h1>Edit Widget</h1>
      <div class="actions">
        <button class="btn btn-secondary" @click="router.push('/widgets')">← Back to Widgets</button>
        <button class="btn btn-secondary" @click="router.push('/')">Devices</button>
        <button class="btn btn-secondary" @click="router.push('/dashboards')">Dashboards</button>
      </div>
    </div>

    <div v-if="loading">Loading...</div>

    <form v-else @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
        <label for="widget-name">Name</label>
        <input id="widget-name" v-model="name" type="text" required data-testid="widget-name" />
      </div>

      <div class="form-group">
        <label for="widget-type">Type</label>
        <select id="widget-type" v-model="type" data-testid="widget-type">
          <option v-for="t in WIDGET_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
        </select>
      </div>

      <div class="form-group">
        <label for="widget-refresh">Refresh Interval (minutes, 15–1440)</label>
        <input
          id="widget-refresh"
          v-model.number="refreshIntervalMinutes"
          type="number"
          min="15"
          max="1440"
          data-testid="widget-refresh"
        />
      </div>

      <div class="form-group">
        <label for="widget-conversion">Conversion Mode</label>
        <select id="widget-conversion" v-model="conversionMode" data-testid="widget-conversion-mode">
          <option value="threshold">Threshold</option>
          <option value="dither">Dither (Floyd-Steinberg)</option>
        </select>
      </div>

      <div v-if="conversionMode === 'threshold'" class="form-group">
        <label for="widget-threshold">Threshold Value (0-255)</label>
        <input
          id="widget-threshold"
          v-model.number="thresholdValue"
          type="number"
          min="0"
          max="255"
          data-testid="widget-threshold-value"
        />
      </div>

      <!-- Type-specific config -->
      <fieldset class="config-section">
        <legend>{{ WIDGET_TYPES.find((t) => t.value === type)?.label }} Configuration</legend>

        <div v-if="type === 'static_text'" class="form-group">
          <label for="cfg-text">Text Content</label>
          <textarea id="cfg-text" v-model="staticText" rows="3" data-testid="widget-cfg-text"></textarea>
        </div>

        <div v-if="type === 'static_image'" class="form-group">
          <label for="cfg-image-url">Image URL / Path</label>
          <input id="cfg-image-url" v-model="staticImageUrl" type="text" data-testid="widget-cfg-image-url" />
        </div>

        <div v-if="type === 'datetime'" class="form-group">
          <label for="cfg-datetime-format">Format</label>
          <input id="cfg-datetime-format" v-model="datetimeFormat" type="text" data-testid="widget-cfg-datetime-format" />
        </div>

        <template v-if="type === 'countdown'">
          <div class="form-group">
            <label for="cfg-countdown-date">Target Date</label>
            <input id="cfg-countdown-date" v-model="countdownTargetDate" type="datetime-local" data-testid="widget-cfg-countdown-date" />
          </div>
          <div class="form-group">
            <label for="cfg-countdown-label">Label</label>
            <input id="cfg-countdown-label" v-model="countdownLabel" type="text" data-testid="widget-cfg-countdown-label" />
          </div>
        </template>

        <div v-if="type === 'google_calendar'" class="form-group">
          <label for="cfg-ics-url">Private iCal (.ics) URL</label>
          <input id="cfg-ics-url" v-model="calendarIcsUrl" type="url" data-testid="widget-cfg-ics-url" />
        </div>

        <template v-if="type === 'immich'">
          <div class="form-group">
            <label for="cfg-immich-server">Immich Server URL</label>
            <input id="cfg-immich-server" v-model="immichServerUrl" type="url" data-testid="widget-cfg-immich-server" />
          </div>
          <div class="form-group">
            <label for="cfg-immich-key">API Key</label>
            <input id="cfg-immich-key" v-model="immichApiKey" type="text" data-testid="widget-cfg-immich-key" />
          </div>
          <div class="form-group">
            <label for="cfg-immich-source">Source</label>
            <select id="cfg-immich-source" v-model="immichSource" data-testid="widget-cfg-immich-source">
              <option value="memories">Memories</option>
              <option value="album">Album</option>
            </select>
          </div>
          <div v-if="immichSource === 'album'" class="form-group">
            <label for="cfg-immich-album">Album ID</label>
            <input id="cfg-immich-album" v-model="immichAlbumId" type="text" data-testid="widget-cfg-immich-album" />
          </div>
        </template>

        <template v-if="type === 'weather'">
          <div class="form-group">
            <label for="cfg-weather-provider">Provider</label>
            <select id="cfg-weather-provider" v-model="weatherProvider" data-testid="widget-cfg-weather-provider">
              <option value="openweathermap">OpenWeatherMap</option>
              <option value="metno">MET Norway</option>
            </select>
          </div>
          <div class="form-group">
            <label for="cfg-weather-lat">Latitude</label>
            <input id="cfg-weather-lat" v-model="weatherLat" type="text" data-testid="widget-cfg-weather-lat" />
          </div>
          <div class="form-group">
            <label for="cfg-weather-lon">Longitude</label>
            <input id="cfg-weather-lon" v-model="weatherLon" type="text" data-testid="widget-cfg-weather-lon" />
          </div>
          <div v-if="weatherProvider === 'openweathermap'" class="form-group">
            <label for="cfg-weather-key">API Key</label>
            <input id="cfg-weather-key" v-model="weatherApiKey" type="text" data-testid="widget-cfg-weather-key" />
          </div>
        </template>
      </fieldset>

      <div class="actions" style="margin-top: 1rem">
        <button type="submit" class="btn" :disabled="submitting" data-testid="widget-save">
          {{ submitting ? 'Saving...' : 'Save Changes' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="router.push('/widgets')">Cancel</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.config-section {
  border: 1px solid #ddd;
  border-radius: 4px;
  padding: 1rem;
  margin-top: 1rem;
}

.config-section legend {
  font-weight: 600;
  padding: 0 0.5rem;
}

textarea {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
  font-family: inherit;
}
</style>
