<script setup lang="ts">
import { computed, ref } from 'vue';
import { checkImmichConnection, listImmichAlbums, type ImmichAlbumSummary } from '../../api';
import TypographyControls, { type TypographyConfig } from '../TypographyControls.vue';
import { AppSegmented, AppSelect, AppCombobox, AppSwitch } from '../controls';
import type { SegmentedOption } from '../controls/AppSegmented.vue';

type ImmichSource = 'memories' | 'favorites' | 'album';
type MemoriesMode = 'thisDay' | 'randomDay';
type MemoriesFallback = 'none' | 'randomDay' | 'favorites' | 'album';
type GridLayout = 'single' | 'two_vertical' | 'two_horizontal' | 'grid_2x2';
type FitMode = 'cover' | 'contain' | 'fill';
type SelectionOrder = 'random' | 'newest' | 'oldest';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const immichServerUrl = ref((props.initialConfig.serverUrl as string) || '');
const immichApiKey = ref((props.initialConfig.apiKey as string) || '');
const immichSource = ref<ImmichSource>((props.initialConfig.source as ImmichSource) || 'memories');
const immichMemoriesMode = ref<MemoriesMode>(
  (props.initialConfig.memoriesMode as MemoriesMode) || 'thisDay',
);
// What the memories source does when a day has no memories. Default 'none'
// (render a localized placeholder). 'album' also needs a fallback album id.
const immichMemoriesFallback = ref<MemoriesFallback>(
  (props.initialConfig.memoriesFallback as MemoriesFallback) || 'none',
);
const immichMemoriesFallbackAlbumId = ref(
  (props.initialConfig.memoriesFallbackAlbumId as string) || '',
);
const immichAlbumId = ref((props.initialConfig.albumId as string) || '');

const immichDateFrom = ref((props.initialConfig.dateFrom as string) || '');
const immichDateTo = ref((props.initialConfig.dateTo as string) || '');

// Selection order (Req 5.1, 5.5) and photos-only filter (Req 6.1, 6.4) apply to
// every source. Both pre-populate from initialConfig and fall back to the
// behavior-preserving defaults (`random`, off) when unset.
const immichOrder = ref<SelectionOrder>((props.initialConfig.order as SelectionOrder) || 'random');
const immichPhotosOnly = ref((props.initialConfig.photosOnly as boolean) || false);

const immichLayout = ref<GridLayout>((props.initialConfig.layout as GridLayout) || 'single');
const immichFitMode = ref<FitMode>((props.initialConfig.fitMode as FitMode) || 'cover');
const immichObjectPosition = ref((props.initialConfig.objectPosition as string) || 'center');
const immichShowOverlay = ref((props.initialConfig.showOverlay as boolean) || false);

// Control option sets (design §4). Every option preserves the existing string
// enum value so the emitted config stays contract-valid.
const sourceOptions: SegmentedOption<ImmichSource>[] = [
  { value: 'memories', label: 'Memories' },
  { value: 'favorites', label: 'Favorites' },
  { value: 'album', label: 'Album' },
];

// Memories mode/fallback carry descriptive labels, so they use AppSelect
// (styled native select) which keeps the full descriptive text visible.
const memoriesModeOptions: { value: MemoriesMode; label: string }[] = [
  { value: 'thisDay', label: 'This day (on this day in past years)' },
  { value: 'randomDay', label: 'Random day' },
];

const memoriesFallbackOptions: { value: MemoriesFallback; label: string }[] = [
  { value: 'none', label: 'Show "No memories" message' },
  { value: 'randomDay', label: 'Show memories from a random past day' },
  { value: 'favorites', label: 'Show a random favorite photo' },
  { value: 'album', label: 'Show a random photo from an album' },
];

const orderOptions: SegmentedOption<SelectionOrder>[] = [
  { value: 'random', label: 'Random' },
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

const layoutOptions: SegmentedOption<GridLayout>[] = [
  { value: 'single', label: 'Single' },
  { value: 'two_vertical', label: '2 Vertical' },
  { value: 'two_horizontal', label: '2 Horizontal' },
  { value: 'grid_2x2', label: '2 × 2 Grid' },
];

const fitOptions: SegmentedOption<FitMode>[] = [
  { value: 'cover', label: 'Cover' },
  { value: 'contain', label: 'Contain' },
  { value: 'fill', label: 'Fill' },
];

const objectPositionOptions: { value: string; label: string }[] = [
  { value: 'center', label: 'Center' },
  { value: 'top', label: 'Top' },
  { value: 'bottom', label: 'Bottom' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
];

// Overlay styling + content controls (Req 1.1-1.3, 1.6, 1.7, 7.1, 7.6). Every
// control pre-populates from initialConfig and falls back to the
// behavior-preserving defaults so existing widgets round-trip unchanged
// (white overlay text handled downstream; band rgba(0,0,0,0.6); content
// date+location on).
const overlayTypography = ref<TypographyConfig>({
  ...((props.initialConfig.overlayTypography as TypographyConfig) || {}),
});
const overlayBackgroundColor = ref(
  (props.initialConfig.overlayBackgroundColor as string) || '#000000',
);
const overlayBackgroundOpacity = ref<number>(
  typeof props.initialConfig.overlayBackgroundOpacity === 'number'
    ? (props.initialConfig.overlayBackgroundOpacity as number)
    : 0.6,
);

const initialOverlayContent =
  (props.initialConfig.overlayContent as { date?: boolean; location?: boolean } | undefined) || {};
const overlayContentDate = ref(initialOverlayContent.date ?? true);
const overlayContentLocation = ref(initialOverlayContent.location ?? true);

// The Date_Range_Filter applies only to the favorites and album sources; the
// memories source is inherently scoped to the current day (Req 3.4, 3.5).
const showDateRange = computed(
  () => immichSource.value === 'favorites' || immichSource.value === 'album',
);

// The capture overlay only applies to the single-image layout (Req 6.3).
const overlayDisabled = computed(() => immichLayout.value !== 'single');

// Overlay styling/content controls are only shown when the overlay is actually
// enabled — i.e. the toggle is on AND the layout supports it (single). This
// mirrors the overlayDisabled gating so the controls appear exactly when the
// overlay would render (Req 1.6, 7.6).
const overlayControlsVisible = computed(() => immichShowOverlay.value && !overlayDisabled.value);

// Album picker options for AppCombobox (searchable, since an instance can have
// many albums). The value stays the album id string so the config is
// contract-valid. A leading empty entry preserves the "Select an album…"
// placeholder that the previous <select> exposed.
const albumComboOptions = computed<{ value: string; label: string }[]>(() => [
  { value: '', label: 'Select an album…' },
  ...albums.value.map((a) => ({ value: a.id, label: `${a.albumName} (${a.assetCount})` })),
]);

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

// Connection check (Req 4.1, 4.3, 4.4): verify the server URL + API key reach a
// working Immich instance via the backend ping helper, mirroring the URL-test
// UX in StaticImageForm. The check does not require the widget to be saved.
const connectionTesting = ref(false);
const connectionResult = ref<{ ok: boolean; error?: string } | null>(null);

async function testConnection() {
  if (!immichServerUrl.value || !immichApiKey.value) return;
  connectionTesting.value = true;
  connectionResult.value = null;
  try {
    connectionResult.value = await checkImmichConnection(immichServerUrl.value, immichApiKey.value);
  } catch (err) {
    connectionResult.value = {
      ok: false,
      error: err instanceof Error ? err.message : 'Connection check failed',
    };
  } finally {
    connectionTesting.value = false;
  }
}

// Album picker (Req 2.1-2.5, 3.1-3.3): when the album source is selected and
// the connection fields are filled, the admin can load the instance's albums
// by name (with asset counts) via the backend Albums_Proxy. The picker just
// sets immichAlbumId; buildConfig() still stores it under `albumId` (Req 2.2).
// A manual album-ID text input stays available as a fallback (Req 2.4).
const albums = ref<ImmichAlbumSummary[]>([]);
const albumsLoading = ref(false);
const albumsError = ref('');

// The Load-albums affordance requires the connection fields (Req 2.1). Sending
// happens server-side via the proxy, so the key never leaves the backend.
const canLoadAlbums = computed(() => !!immichServerUrl.value && !!immichApiKey.value);

// The currently selected album's summary, when it's present in the loaded list
// — used to surface its asset count and warn on an empty album (Req 3.2, 3.3).
const selectedAlbum = computed(() => albums.value.find((a) => a.id === immichAlbumId.value));

const selectedAlbumEmpty = computed(
  () => !!selectedAlbum.value && selectedAlbum.value.assetCount === 0,
);

async function loadAlbums() {
  if (!canLoadAlbums.value) return;
  albumsLoading.value = true;
  albumsError.value = '';
  try {
    const res = await listImmichAlbums(immichServerUrl.value, immichApiKey.value);
    if (res.error) {
      // Structured failure from the proxy (unreachable/rejected key): surface
      // the message and keep the manual input as a fallback (Req 2.4).
      albums.value = [];
      albumsError.value = res.error;
      return;
    }
    albums.value = res.albums ?? [];
    if (albums.value.length === 0) {
      albumsError.value = 'No albums were returned for this connection.';
    }
  } catch (err) {
    albums.value = [];
    albumsError.value = err instanceof Error ? err.message : 'Failed to load albums';
  } finally {
    albumsLoading.value = false;
  }
}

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
    // Selection order and photos-only apply to all sources (Req 5.1, 6.1).
    order: immichOrder.value,
    photosOnly: immichPhotosOnly.value,
    // Overlay styling + content are always emitted (regardless of the current
    // overlay-enabled/layout state) so a saved widget round-trips its overlay
    // configuration on edit (Req 1.7). Opacity is kept numeric.
    overlayTypography: { ...overlayTypography.value },
    overlayBackgroundColor: overlayBackgroundColor.value,
    overlayBackgroundOpacity: Number(overlayBackgroundOpacity.value),
    overlayContent: {
      date: overlayContentDate.value,
      location: overlayContentLocation.value,
    },
  };
  if (immichSource.value === 'album') {
    cfg.albumId = immichAlbumId.value;
  }
  // The memories mode (this day vs. a random past day) only applies to the
  // memories source; other sources ignore it.
  if (immichSource.value === 'memories') {
    cfg.memoriesMode = immichMemoriesMode.value;
    // Fallback for days with no memories. The album id is only relevant when
    // the fallback draws from an album.
    cfg.memoriesFallback = immichMemoriesFallback.value;
    if (immichMemoriesFallback.value === 'album' && immichMemoriesFallbackAlbumId.value) {
      cfg.memoriesFallbackAlbumId = immichMemoriesFallbackAlbumId.value;
    }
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
      <div class="connection-test">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="connectionTesting || !immichServerUrl || !immichApiKey"
          data-testid="widget-immich-test-connection-btn"
          @click="testConnection"
        >
          {{ connectionTesting ? 'Testing...' : 'Test connection' }}
        </button>
        <div v-if="connectionResult" class="connection-test-result">
          <span
            v-if="connectionResult.ok"
            class="test-success"
            data-testid="widget-immich-connection-success"
          >
            &#x2713; Connected
          </span>
          <span v-else class="test-error" data-testid="widget-immich-connection-error">
            &#x2717; {{ connectionResult.error || 'Connection failed' }}
          </span>
        </div>
      </div>
    </div>

    <div class="form-group">
      <label id="cfg-immich-source-label">Source</label>
      <AppSegmented
        v-model="immichSource"
        :options="sourceOptions"
        aria-label="Source"
        data-testid="widget-cfg-immich-source"
      />
    </div>

    <div v-if="immichSource === 'memories'" class="form-group">
      <label id="cfg-immich-memories-mode-label">Memories</label>
      <AppSelect
        v-model="immichMemoriesMode"
        :options="memoriesModeOptions"
        data-testid="widget-cfg-immich-memories-mode"
      />
      <p class="help-text">
        "This day" shows memories from today's date in past years. "Random day" picks memories from
        a random past day.
      </p>
    </div>

    <div v-if="immichSource === 'memories'" class="form-group">
      <label id="cfg-immich-memories-fallback-label">When no memories for the day</label>
      <AppSelect
        v-model="immichMemoriesFallback"
        :options="memoriesFallbackOptions"
        data-testid="widget-cfg-immich-memories-fallback"
      />
      <p class="help-text">
        Chooses what to display when the selected day has no memories. "No memories" shows a
        localized placeholder in your dashboard language.
      </p>

      <div v-if="immichMemoriesFallback === 'album'" class="album-manual">
        <label for="cfg-immich-memories-fallback-album">Fallback album</label>
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="albumsLoading || !canLoadAlbums"
          data-testid="widget-immich-fallback-load-albums-btn"
          @click="loadAlbums"
        >
          {{ albumsLoading ? 'Loading...' : albums.length ? 'Refresh albums' : 'Load albums' }}
        </button>
        <span v-if="!canLoadAlbums" class="help-text album-load-hint">
          Fill in the server URL and API key to load albums.
        </span>

        <AppCombobox
          v-if="albums.length"
          v-model="immichMemoriesFallbackAlbumId"
          :options="albumComboOptions"
          placeholder="Search albums…"
          class="album-select"
          data-testid="widget-cfg-immich-memories-fallback-album-select"
        />

        <input
          id="cfg-immich-memories-fallback-album"
          v-model="immichMemoriesFallbackAlbumId"
          type="text"
          placeholder="Album ID"
          data-testid="widget-cfg-immich-memories-fallback-album"
        />
        <p class="help-text">Load albums to pick by name, or enter an album ID directly.</p>
      </div>
    </div>

    <div v-if="immichSource === 'album'" class="form-group">
      <label id="cfg-immich-album-label">Album</label>
      <div class="album-load">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="albumsLoading || !canLoadAlbums"
          data-testid="widget-immich-load-albums-btn"
          @click="loadAlbums"
        >
          {{ albumsLoading ? 'Loading...' : albums.length ? 'Refresh albums' : 'Load albums' }}
        </button>
        <span v-if="!canLoadAlbums" class="help-text album-load-hint">
          Fill in the server URL and API key to load albums.
        </span>
      </div>

      <AppCombobox
        v-if="albums.length"
        v-model="immichAlbumId"
        :options="albumComboOptions"
        placeholder="Search albums…"
        class="album-select"
        data-testid="widget-cfg-immich-album-select"
      />

      <p
        v-if="selectedAlbumEmpty"
        class="album-empty-warning"
        data-testid="widget-immich-album-empty-warning"
      >
        This album is empty — it has no photos to display.
      </p>

      <p v-if="albumsError" class="album-error" data-testid="widget-immich-albums-error">
        {{ albumsError }}
      </p>

      <div class="album-manual">
        <label for="cfg-immich-album">Album ID (manual)</label>
        <input
          id="cfg-immich-album"
          v-model="immichAlbumId"
          type="text"
          data-testid="widget-cfg-immich-album"
        />
        <p class="help-text">Load albums to pick by name, or enter an album ID directly.</p>
      </div>
    </div>

    <div v-if="showDateRange" class="form-group">
      <label>Date Range (optional)</label>
      <p class="help-text">
        Limit photos to those captured within this range. Leave either side empty for an open-ended
        range.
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
      <p v-if="dateRangeError" class="date-range-error" data-testid="widget-cfg-immich-date-error">
        {{ dateRangeError }}
      </p>
    </div>

    <div class="form-group">
      <label id="cfg-immich-order-label">Selection order</label>
      <AppSegmented
        v-model="immichOrder"
        :options="orderOptions"
        aria-label="Selection order"
        data-testid="widget-cfg-immich-order"
      />
    </div>

    <!--
      Display setting group (design §7): layout / fit / object-position are
      short controls that sit two-per-row on widescreen and stack below 768px.
      Every value keeps its existing string-enum contract.
    -->
    <div class="form-grid">
      <div class="form-group">
        <label id="cfg-immich-layout-label">Layout</label>
        <AppSegmented
          v-model="immichLayout"
          :options="layoutOptions"
          aria-label="Layout"
          data-testid="widget-cfg-immich-layout"
        />
      </div>

      <div class="form-group">
        <label id="cfg-immich-fit-label">Fit Mode</label>
        <AppSegmented
          v-model="immichFitMode"
          :options="fitOptions"
          aria-label="Fit Mode"
          data-testid="widget-cfg-immich-fit"
        />
      </div>

      <div class="form-group">
        <label id="cfg-immich-position-label">Object Position</label>
        <AppSelect
          v-model="immichObjectPosition"
          :options="objectPositionOptions"
          data-testid="widget-cfg-immich-position"
        />
      </div>
    </div>

    <!--
      Toggle group (design §7): the photos-only and capture-overlay switches
      pair two-per-row on widescreen and stack below 768px. Their help text
      stays with each switch. Booleans are emitted unchanged.
    -->
    <div class="form-grid">
      <div class="form-group">
        <AppSwitch
          v-model="immichPhotosOnly"
          label="Photos only"
          data-testid="widget-cfg-immich-photos-only"
        />
        <p class="help-text" data-testid="widget-cfg-immich-photos-only-help">
          Excludes screenshots and other non-camera images, keeping only genuine photos taken with a
          camera.
        </p>
      </div>

      <div class="form-group">
        <AppSwitch
          v-model="immichShowOverlay"
          :disabled="overlayDisabled"
          label="Show capture overlay (date & location)"
          data-testid="widget-cfg-immich-overlay"
        />
        <p class="help-text" data-testid="widget-cfg-immich-overlay-help">
          The capture overlay applies only to the single-image layout.
        </p>
      </div>
    </div>

    <!--
      Overlay styling + content controls (Req 1.1-1.3, 1.6, 7.6). Shown only
      when the overlay is enabled and the layout supports it (single).
    -->
    <div
      v-if="overlayControlsVisible"
      class="overlay-controls"
      data-testid="widget-cfg-immich-overlay-controls"
    >
      <TypographyControls v-model="overlayTypography" />

      <div class="form-group">
        <label>Overlay band background</label>
        <div class="overlay-band">
          <div class="overlay-band-field">
            <label for="cfg-immich-overlay-bg-color">Color</label>
            <input
              id="cfg-immich-overlay-bg-color"
              v-model="overlayBackgroundColor"
              type="color"
              data-testid="widget-cfg-immich-overlay-bg-color"
            />
          </div>
          <div class="overlay-band-field">
            <label for="cfg-immich-overlay-bg-opacity">Opacity</label>
            <input
              id="cfg-immich-overlay-bg-opacity"
              v-model.number="overlayBackgroundOpacity"
              type="number"
              step="0.1"
              min="0"
              max="1"
              data-testid="widget-cfg-immich-overlay-bg-opacity"
            />
          </div>
        </div>
        <p class="help-text">
          The band drawn behind the overlay text. Opacity ranges from 0 (transparent) to 1 (opaque).
        </p>
      </div>

      <div class="form-group">
        <label>Overlay content</label>
        <div class="overlay-content-switches">
          <AppSwitch
            v-model="overlayContentDate"
            label="Date"
            data-testid="widget-cfg-immich-overlay-content-date"
          />
          <AppSwitch
            v-model="overlayContentLocation"
            label="Location"
            data-testid="widget-cfg-immich-overlay-content-location"
          />
        </div>
        <p class="help-text">
          Choose which details appear in the overlay. A detail is shown only when its metadata is
          available.
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
input[type='url'],
input[type='text'] {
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

.help-text {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 var(--space-2);
}

.date-range {
  display: flex;
  gap: var(--space-3);
}

.date-range-field {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.date-range-field label {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.date-range-field input[type='date'] {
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

.date-range-error {
  color: var(--color-danger);
  font-size: var(--font-sm);
  margin: var(--space-2) 0 0;
}

.album-load {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  margin-bottom: var(--space-2);
}

.album-load-hint {
  margin: 0;
}

.album-select {
  margin-bottom: var(--space-2);
}

.album-manual {
  margin-top: var(--space-2);
}

.album-manual label {
  display: block;
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  margin-bottom: var(--space-1);
}

.album-empty-warning {
  color: var(--color-warning);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 var(--space-2);
}

.album-error {
  color: var(--color-danger);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 var(--space-2);
}

.connection-test {
  margin-top: var(--space-2);
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.connection-test-result {
  font-size: var(--font-sm);
}

.test-success {
  color: var(--color-success);
}

.test-error {
  color: var(--color-danger);
}

.overlay-controls {
  margin-top: var(--space-2);
}

.overlay-content-switches {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.overlay-band {
  display: flex;
  gap: var(--space-3);
}

.overlay-band-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.overlay-band-field label {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.overlay-band-field input[type='color'] {
  width: 48px;
  height: 34px;
  padding: 2px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  cursor: pointer;
}

.overlay-band-field input[type='number'] {
  width: 6rem;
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
