<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getWidget, updateWidget, uploadWidgetImage, ApiError } from '../api';
import TypographyControls from '../components/TypographyControls.vue';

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
const previewHtml = ref('');
const showPreview = ref(false);
const previewing = ref(false);

// Type-specific config fields
const staticText = ref('');
const imageSourceMode = ref<'upload' | 'url'>('upload');
const staticImageUrl = ref('');
const imageFile = ref<File | null>(null);

function onImageFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  imageFile.value = input.files?.[0] ?? null;
}

const showRefreshInterval = computed(() => {
  if (type.value === 'static_text') return false;
  if (type.value === 'static_image' && imageSourceMode.value === 'upload') return false;
  return true;
});
const objectFit = ref('contain');
const objectPosition = ref('center');
const formatPattern = ref('HH:mm');
const selectedPreset = ref('HH:mm');
const useCustomPattern = ref(false);
const countdownDate = ref('');
const countdownTime = ref('00:00');
const countdownLabel = ref('');
const calendarIcsUrl = ref('');
const immichServerUrl = ref('');
const immichApiKey = ref('');
const immichSource = ref<'memories' | 'album'>('memories');
const immichAlbumId = ref('');
const urlTestResult = ref<{ reachable: boolean; detectedType?: string; error?: string } | null>(null);
const urlTesting = ref(false);
const weatherProvider = ref<'openweathermap' | 'metno'>('openweathermap');
const weatherLat = ref('');
const weatherLon = ref('');
const weatherApiKey = ref('');

const typography = ref({
  fontFamily: 'System Default',
  fontSize: 16,
  fontWeight: 'normal' as 'normal' | 'bold',
  textAlign: 'left' as 'left' | 'center' | 'right',
  textColor: '#000000',
});

const WIDGET_TYPES = [
  { value: 'static_text', label: 'Static Text' },
  { value: 'static_image', label: 'Static Image' },
  { value: 'datetime', label: 'Date/Time' },
  { value: 'countdown', label: 'Countdown' },
  { value: 'google_calendar', label: 'Google Calendar' },
  { value: 'immich', label: 'Immich' },
  { value: 'weather', label: 'Weather' },
];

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

function onPresetChange() {
  if (selectedPreset.value === '__custom__') {
    useCustomPattern.value = true;
  } else {
    useCustomPattern.value = false;
    formatPattern.value = selectedPreset.value;
  }
}

async function testImageUrl() {
  if (!staticImageUrl.value) return;
  urlTesting.value = true;
  urlTestResult.value = null;
  try {
    const res = await fetch(`/api/widgets/test-url?url=${encodeURIComponent(staticImageUrl.value)}`, {
      credentials: 'include',
    });
    urlTestResult.value = await res.json();
  } catch {
    urlTestResult.value = { reachable: false, error: 'Network error' };
  } finally {
    urlTesting.value = false;
  }
}

function loadConfig(cfg: Record<string, unknown>) {
  conversionMode.value = (cfg.conversionMode as string) || 'threshold';
  thresholdValue.value = (cfg.thresholdValue as number) || 128;

  switch (type.value) {
    case 'static_text':
      staticText.value = (cfg.text as string) || '';
      break;
    case 'static_image':
      imageSourceMode.value = (cfg.imageSourceMode as 'upload' | 'url') || 'upload';
      staticImageUrl.value = (cfg.sourceUrl as string) || (cfg.imageUrl as string) || '';
      objectFit.value = (cfg.objectFit as string) || 'contain';
      objectPosition.value = (cfg.objectPosition as string) || 'center';
      break;
    case 'datetime':
      {
        const pattern = (cfg.formatPattern as string) || (cfg.format as string) || 'HH:mm';
        formatPattern.value = pattern;
        const matchingPreset = FORMAT_PRESETS.find((p) => p.value === pattern);
        if (matchingPreset && matchingPreset.value !== '__custom__') {
          selectedPreset.value = pattern;
          useCustomPattern.value = false;
        } else {
          selectedPreset.value = '__custom__';
          useCustomPattern.value = true;
        }
      }
      break;
    case 'countdown': {
      const td = (cfg.targetDate as string) || '';
      if (td.includes('T')) {
        countdownDate.value = td.split('T')[0];
        const timePart = td.split('T')[1];
        countdownTime.value = timePart ? timePart.slice(0, 5) : '00:00';
      } else {
        countdownDate.value = td;
        countdownTime.value = '00:00';
      }
      countdownLabel.value = (cfg.label as string) || '';
      break;
    }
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

  if (['static_text', 'datetime', 'countdown'].includes(type.value)) {
    typography.value = {
      fontFamily: (cfg.fontFamily as string) || 'System Default',
      fontSize: (cfg.fontSize as number) || 16,
      fontWeight: (cfg.fontWeight as 'normal' | 'bold') || 'normal',
      textAlign: (cfg.textAlign as 'left' | 'center' | 'right') || 'left',
      textColor: (cfg.textColor as string) || '#000000',
    };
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
      cfg.imageSourceMode = imageSourceMode.value;
      if (imageSourceMode.value === 'url') {
        cfg.sourceUrl = staticImageUrl.value;
      }
      cfg.objectFit = objectFit.value;
      cfg.objectPosition = objectPosition.value;
      break;
    case 'datetime':
      cfg.formatPattern = formatPattern.value;
      break;
    case 'countdown':
      cfg.targetDate = `${countdownDate.value}T${countdownTime.value || '00:00'}:00`;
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

  if (['static_text', 'datetime', 'countdown'].includes(type.value)) {
    Object.assign(cfg, typography.value);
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
    // Upload image file after saving if in upload mode with a new file
    if (type.value === 'static_image' && imageSourceMode.value === 'upload' && imageFile.value) {
      await uploadWidgetImage(widgetId, imageFile.value);
    }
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

async function handlePreview() {
  previewing.value = true;
  previewHtml.value = '';
  error.value = '';
  try {
    const res = await fetch('/api/widgets/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ type: type.value, config: buildConfig() }),
    });
    if (!res.ok) throw new Error('Preview failed');
    previewHtml.value = await res.text();
    showPreview.value = true;
  } catch {
    error.value = 'Failed to generate preview';
  } finally {
    previewing.value = false;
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

      <div v-if="showRefreshInterval" class="form-group">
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
      <div v-else class="form-group">
        <p class="info-text">Static widgets don't need periodic refreshes. The content is updated only when you save.</p>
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

        <!-- static_image -->
        <template v-if="type === 'static_image'">
          <div class="form-group">
            <label>Image Source</label>
            <div class="radio-group" data-testid="widget-cfg-image-source-mode">
              <label>
                <input type="radio" v-model="imageSourceMode" value="upload" /> Upload
              </label>
              <label>
                <input type="radio" v-model="imageSourceMode" value="url" /> URL
              </label>
            </div>
          </div>

          <div v-if="imageSourceMode === 'upload'" class="form-group">
            <label for="cfg-image-file">Image File</label>
            <input
              id="cfg-image-file"
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              data-testid="widget-cfg-image-file"
              @change="onImageFileChange"
            />
          </div>

          <div v-if="imageSourceMode === 'url'" class="form-group">
            <label for="cfg-image-url">Image URL</label>
            <input id="cfg-image-url" v-model="staticImageUrl" type="text" data-testid="widget-cfg-image-url" />
          </div>

          <div v-if="imageSourceMode === 'url'" class="form-group">
            <button type="button" class="btn btn-secondary" @click="testImageUrl" :disabled="urlTesting || !staticImageUrl" data-testid="widget-test-url-btn">
              {{ urlTesting ? 'Testing...' : 'Test URL' }}
            </button>
            <div v-if="urlTestResult" class="url-test-result">
              <span v-if="urlTestResult.reachable" class="test-success">&#x2713; Reachable &mdash; {{ urlTestResult.detectedType }}</span>
              <span v-else class="test-error">&#x2717; {{ urlTestResult.error || 'Not reachable' }}</span>
            </div>
          </div>

          <div class="form-group">
            <label for="cfg-object-fit">Object Fit</label>
            <select id="cfg-object-fit" v-model="objectFit" data-testid="widget-cfg-object-fit">
              <option value="contain">Contain</option>
              <option value="cover">Cover</option>
              <option value="fill">Fill</option>
              <option value="none">None (original size)</option>
            </select>
          </div>
          <div class="form-group">
            <label for="cfg-object-position">Object Position</label>
            <select id="cfg-object-position" v-model="objectPosition" data-testid="widget-cfg-object-position">
              <option value="center">Center</option>
              <option value="top">Top</option>
              <option value="bottom">Bottom</option>
              <option value="left">Left</option>
              <option value="right">Right</option>
            </select>
          </div>
        </template>

        <!-- datetime -->
        <template v-if="type === 'datetime'">
          <div class="form-group">
            <label for="cfg-datetime-format">Format Pattern</label>
            <select id="cfg-datetime-format" v-model="selectedPreset" data-testid="widget-cfg-datetime-format" @change="onPresetChange">
              <option v-for="p in FORMAT_PRESETS" :key="p.value" :value="p.value">{{ p.label }}</option>
            </select>
          </div>
          <div v-if="useCustomPattern" class="form-group">
            <label for="cfg-datetime-custom">Custom Pattern (dayjs format)</label>
            <input id="cfg-datetime-custom" v-model="formatPattern" type="text" placeholder="e.g. dddd, D MMMM YYYY" data-testid="widget-cfg-datetime-custom" />
            <small>Uses dayjs format tokens: YYYY, MM, DD, HH, mm, ss, etc.</small>
          </div>
        </template>

        <template v-if="type === 'countdown'">
          <div class="form-group">
            <label for="cfg-countdown-date">Target Date</label>
            <input id="cfg-countdown-date" v-model="countdownDate" type="date" data-testid="widget-cfg-countdown-date" />
          </div>
          <div class="form-group">
            <label for="cfg-countdown-time">Target Time (optional, defaults to midnight)</label>
            <input id="cfg-countdown-time" v-model="countdownTime" type="time" data-testid="widget-cfg-countdown-time" />
          </div>
          <div class="form-group">
            <label for="cfg-countdown-label">Label (optional)</label>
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

      <TypographyControls
        v-if="['static_text', 'datetime', 'countdown'].includes(type)"
        v-model="typography"
      />
      <p v-if="['static_text', 'datetime', 'countdown'].includes(type)" class="advisory-text" data-testid="monochrome-advisory">
        &#x2139;&#xFE0F; Dashboards render in monochrome. Text color will be converted to black or white based on the conversion mode above.
      </p>

      <div class="actions" style="margin-top: 1rem">
        <button type="submit" class="btn" :disabled="submitting" data-testid="widget-save">
          {{ submitting ? 'Saving...' : 'Save Changes' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="handlePreview" :disabled="previewing" data-testid="widget-preview-btn">
          {{ previewing ? 'Loading...' : 'Preview' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="router.push('/widgets')">Cancel</button>
      </div>
    </form>

    <div v-if="showPreview" class="preview-modal">
      <div class="preview-header">
        <span>Widget Preview</span>
        <button class="btn btn-secondary" @click="showPreview = false">Close</button>
      </div>
      <iframe :srcdoc="previewHtml" class="preview-iframe" sandbox="allow-same-origin"></iframe>
    </div>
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

.info-text {
  color: #666;
  font-size: 0.9rem;
  font-style: italic;
}

.radio-group {
  display: flex;
  gap: 1rem;
}

.radio-group label {
  display: flex;
  align-items: center;
  gap: 0.25rem;
  cursor: pointer;
}

.url-test-result {
  margin-top: 0.5rem;
  font-size: 0.9rem;
}

.test-success {
  color: #2e7d32;
}

.test-error {
  color: #c62828;
}

.preview-modal {
  margin-top: 1rem;
  border: 1px solid #ddd;
  border-radius: 4px;
  overflow: hidden;
}

.preview-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.5rem;
  background: #f5f5f5;
}

.preview-iframe {
  width: 100%;
  height: 300px;
  border: none;
}

.advisory-text {
  color: #666;
  font-size: 0.85rem;
  margin-top: 0.5rem;
  padding: 0.5rem;
  background: #f9f9f9;
  border-radius: 4px;
  border-left: 3px solid #ccc;
}
</style>
