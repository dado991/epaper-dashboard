<script setup lang="ts">
import { computed, ref } from 'vue';

type ImmichSource = 'memories' | 'favorites' | 'album';
type MemoriesMode = 'thisDay' | 'randomDay';
type GridLayout = 'single' | 'two_vertical' | 'two_horizontal' | 'grid_2x2';
type FitMode = 'cover' | 'contain' | 'fill';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const immichServerUrl = ref((props.initialConfig.serverUrl as string) || '');
const immichApiKey = ref((props.initialConfig.apiKey as string) || '');
const immichSource = ref<ImmichSource>(
  (props.initialConfig.source as ImmichSource) || 'memories',
);
const immichMemoriesMode = ref<MemoriesMode>(
  (props.initialConfig.memoriesMode as MemoriesMode) || 'thisDay',
);
const immichAlbumId = ref((props.initialConfig.albumId as string) || '');

const immichDateFrom = ref((props.initialConfig.dateFrom as string) || '');
const immichDateTo = ref((props.initialConfig.dateTo as string) || '');

const immichLayout = ref<GridLayout>(
  (props.initialConfig.layout as GridLayout) || 'single',
);
const immichFitMode = ref<FitMode>((props.initialConfig.fitMode as FitMode) || 'cover');
const immichObjectPosition = ref((props.initialConfig.objectPosition as string) || 'center');
const immichShowOverlay = ref((props.initialConfig.showOverlay as boolean) || false);

// The Date_Range_Filter applies only to the favorites and album sources; the
// memories source is inherently scoped to the current day (Req 3.4, 3.5).
const showDateRange = computed(
  () => immichSource.value === 'favorites' || immichSource.value === 'album',
);

// The capture overlay only applies to the single-image layout (Req 6.3).
const overlayDisabled = computed(() => immichLayout.value !== 'single');

// Client-side validation: when both dates are set and the start is after the
// end, surface a message and block save (Req 3.6). Only meaningful while the
// date range is visible (favorites/album).
const dateRangeError = computed(() => {
  if (!showDateRange.value) return '';
  if (!immichDateFrom.value || !immichDateTo.value) return '';
  return immichDateFrom.value > immichDateTo.value
    ? 'Start date must be on or before the end date.'
    : '';
});

function buildConfig(): Record<string, unknown> {
  // Block save with a validation message when the date range is invalid. The
  // WidgetFormShell invokes buildConfig() inside its submit try/catch, so
  // throwing here prevents the widget from being saved (Req 3.6). The inline
  // message below shows the user exactly what to fix.
  if (dateRangeError.value) {
    throw new Error(dateRangeError.value);
  }
  const cfg: Record<string, unknown> = {
    serverUrl: immichServerUrl.value,
    apiKey: immichApiKey.value,
    source: immichSource.value,
    layout: immichLayout.value,
    fitMode: immichFitMode.value,
    objectPosition: immichObjectPosition.value,
    showOverlay: immichShowOverlay.value,
  };
  if (immichSource.value === 'album') {
    cfg.albumId = immichAlbumId.value;
  }
  // The memories mode (this day vs. a random past day) only applies to the
  // memories source; other sources ignore it.
  if (immichSource.value === 'memories') {
    cfg.memoriesMode = immichMemoriesMode.value;
  }
  // Only pass the date range through for sources that support it; the memories
  // source ignores it (Req 3.4, 3.5).
  if (showDateRange.value) {
    if (immichDateFrom.value) {
      cfg.dateFrom = immichDateFrom.value;
    }
    if (immichDateTo.value) {
      cfg.dateTo = immichDateTo.value;
    }
  }
  return cfg;
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="immich-form">
    <div class="form-group">
      <label for="cfg-immich-server">Immich Server URL</label>
      <input
        id="cfg-immich-server"
        v-model="immichServerUrl"
        type="url"
        data-testid="widget-cfg-immich-server"
      />
    </div>

    <div class="form-group">
      <label for="cfg-immich-key">API Key</label>
      <input
        id="cfg-immich-key"
        v-model="immichApiKey"
        type="text"
        data-testid="widget-cfg-immich-key"
      />
    </div>

    <div class="form-group">
      <label for="cfg-immich-source">Source</label>
      <select
        id="cfg-immich-source"
        v-model="immichSource"
        data-testid="widget-cfg-immich-source"
      >
        <option value="memories">Memories</option>
        <option value="favorites">Favorites</option>
        <option value="album">Album</option>
      </select>
    </div>

    <div v-if="immichSource === 'memories'" class="form-group">
      <label for="cfg-immich-memories-mode">Memories</label>
      <select
        id="cfg-immich-memories-mode"
        v-model="immichMemoriesMode"
        data-testid="widget-cfg-immich-memories-mode"
      >
        <option value="thisDay">This day (on this day in past years)</option>
        <option value="randomDay">Random day</option>
      </select>
      <p class="help-text">
        "This day" shows memories from today's date in past years. "Random day"
        picks memories from a random past day.
      </p>
    </div>

    <div v-if="immichSource === 'album'" class="form-group">
      <label for="cfg-immich-album">Album ID</label>
      <input
        id="cfg-immich-album"
        v-model="immichAlbumId"
        type="text"
        data-testid="widget-cfg-immich-album"
      />
    </div>

    <div v-if="showDateRange" class="form-group">
      <label>Date Range (optional)</label>
      <p class="help-text">
        Limit photos to those captured within this range. Leave either side empty
        for an open-ended range.
      </p>
      <div class="date-range">
        <div class="date-range-field">
          <label for="cfg-immich-date-from">From</label>
          <input
            id="cfg-immich-date-from"
            v-model="immichDateFrom"
            type="date"
            data-testid="widget-cfg-immich-date-from"
          />
        </div>
        <div class="date-range-field">
          <label for="cfg-immich-date-to">To</label>
          <input
            id="cfg-immich-date-to"
            v-model="immichDateTo"
            type="date"
            data-testid="widget-cfg-immich-date-to"
          />
        </div>
      </div>
      <p
        v-if="dateRangeError"
        class="date-range-error"
        data-testid="widget-cfg-immich-date-error"
      >
        {{ dateRangeError }}
      </p>
    </div>

    <div class="form-group">
      <label for="cfg-immich-layout">Layout</label>
      <select
        id="cfg-immich-layout"
        v-model="immichLayout"
        data-testid="widget-cfg-immich-layout"
      >
        <option value="single">Single</option>
        <option value="two_vertical">2 Vertical (stacked)</option>
        <option value="two_horizontal">2 Horizontal (side by side)</option>
        <option value="grid_2x2">2 × 2 Grid</option>
      </select>
    </div>

    <div class="form-group">
      <label for="cfg-immich-fit">Fit Mode</label>
      <select
        id="cfg-immich-fit"
        v-model="immichFitMode"
        data-testid="widget-cfg-immich-fit"
      >
        <option value="cover">Cover</option>
        <option value="contain">Contain</option>
        <option value="fill">Fill</option>
      </select>
    </div>

    <div class="form-group">
      <label for="cfg-immich-position">Object Position</label>
      <select
        id="cfg-immich-position"
        v-model="immichObjectPosition"
        data-testid="widget-cfg-immich-position"
      >
        <option value="center">Center</option>
        <option value="top">Top</option>
        <option value="bottom">Bottom</option>
        <option value="left">Left</option>
        <option value="right">Right</option>
      </select>
    </div>

    <div class="form-group">
      <label class="checkbox-label" :class="{ 'checkbox-label-disabled': overlayDisabled }">
        <input
          v-model="immichShowOverlay"
          type="checkbox"
          :disabled="overlayDisabled"
          data-testid="widget-cfg-immich-overlay"
        />
        Show capture overlay (date &amp; location)
      </label>
      <p class="help-text" data-testid="widget-cfg-immich-overlay-help">
        The capture overlay applies only to the single-image layout.
      </p>
    </div>
  </div>
</template>

<style scoped>
input[type='url'],
input[type='text'],
select {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
  font-family: inherit;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  cursor: pointer;
}

.checkbox-label input[type='checkbox'] {
  width: auto;
}

.checkbox-label-disabled {
  color: #999;
  cursor: not-allowed;
}

.checkbox-label-disabled input[type='checkbox'] {
  cursor: not-allowed;
}

.help-text {
  color: #666;
  font-size: 0.85rem;
  margin: 0.25rem 0 0.5rem;
}

.date-range {
  display: flex;
  gap: 0.75rem;
}

.date-range-field {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 0.25rem;
}

.date-range-field label {
  font-size: 0.85rem;
  color: #666;
}

.date-range-field input[type='date'] {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
  font-family: inherit;
}

.date-range-error {
  color: #c62828;
  font-size: 0.85rem;
  margin: 0.5rem 0 0;
}
</style>
