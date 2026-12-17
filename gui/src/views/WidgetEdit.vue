<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getWidget,
  generateWidgetPreview,
  refreshWidgetData,
  cloneWidget,
  deleteWidget,
  ApiError,
  type EventQuery,
  type WidgetDataSource,
  type PreviewSize,
} from '../api';
import { WIDGET_TYPE_REGISTRY } from '../components/widgets/index';
import WidgetFormShell from '../components/widgets/WidgetFormShell.vue';
import { AppSegmented, type SegmentedOption } from '../components/controls';
import { useEventLog } from '../composables/useEventLog';
import { useConfirmDialog } from '../composables/useConfirmDialog';
import EventLog from '../components/EventLog.vue';

const route = useRoute();
const router = useRouter();
const { confirm } = useConfirmDialog();
const widgetId = computed(() => Number(route.params.id));

// Entity-scoped event log for this widget
const eventQuery = computed<EventQuery>(() => ({ widgetId: widgetId.value }));
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const widget = ref<{
  name: string;
  type: string;
  minFetchIntervalMinutes: number;
  dataSource: WidgetDataSource;
  dailyQuota: boolean;
} | null>(null);
const parsedConfig = ref<Record<string, unknown>>({});
const loading = ref(true);
const error = ref('');
const previewing = ref(false);

// Manual data-fetch state (calendar, weather, immich, etc.)
const fetching = ref(false);
const lastFetchedAt = ref<string | null>(null);
const lastFetchStatus = ref<string | null>(null);

/**
 * Only remote widgets pull data from a provider and can be refreshed on demand.
 * Static widgets (static_text / upload-mode static_image) and computed widgets
 * (datetime / countdown / world_clocks, derived in-memory at render time) have
 * nothing to fetch, so the manual-fetch action is hidden for them. Driven by
 * the backend's `dataSource` classification — the single source of truth.
 */
const canFetchData = computed(() => widget.value?.dataSource === 'remote');

function formatFetchStatus(status: string | null): string {
  if (status === 'ok') return 'OK';
  if (status === 'error') return 'Error';
  if (status === 'pending') return 'Pending';
  if (status === 'fetching') return 'Fetching…';
  return status ?? '—';
}

/** URL for the preview image: starts as the persisted preview, replaced by Generate Preview blob */
const previewImageUrl = ref('');
/** Track blob URLs so we can revoke them on cleanup */
let currentBlobUrl: string | null = null;

/**
 * Size for a *generated* preview (Req 9.4). The persisted preview is always
 * Small (set by the backend); this toggle only affects the on-demand "Generate
 * Preview" action. Defaults to Small.
 */
const previewSize = ref<PreviewSize>('small');
const previewSizeOptions: SegmentedOption<PreviewSize>[] = [
  { value: 'small', label: 'Small' },
  { value: 'large', label: 'Large' },
];

const shellRef = ref<InstanceType<typeof WidgetFormShell> | null>(null);

const resolvedFormComponent = computed(() => {
  if (!widget.value) return null;
  const entry = WIDGET_TYPE_REGISTRY[widget.value.type];
  return entry?.component ?? null;
});

const typeError = computed(() => {
  if (!widget.value) return '';
  if (!WIDGET_TYPE_REGISTRY[widget.value.type]) {
    return `Unrecognized widget type: "${widget.value.type}"`;
  }
  return '';
});

const showMonochromeAdvisory = computed(() => {
  if (!widget.value) return false;
  return ['static_text', 'datetime', 'countdown'].includes(widget.value.type);
});

async function loadWidget() {
  loading.value = true;
  error.value = '';
  try {
    const w = await getWidget(widgetId.value);
    widget.value = {
      name: w.name,
      type: w.type,
      // Default new remote widgets to 15 min (Req 3.6). The backend seeds
      // remote widgets at 15 on create, but guard here so a 0/undefined value
      // never shows the slider at the wrong default.
      minFetchIntervalMinutes: w.minFetchIntervalMinutes ?? 15,
      dataSource: w.dataSource,
      dailyQuota: w.dailyQuota,
    };
    lastFetchedAt.value = w.lastFetchedAt;
    lastFetchStatus.value = w.lastFetchStatus;
    const cfg = typeof w.config === 'string' ? JSON.parse(w.config) : w.config;
    parsedConfig.value = cfg || {};

    // Show the persisted preview by default (with cache-busting)
    const bust = w.previewGeneratedAt ? '?t=' + encodeURIComponent(w.previewGeneratedAt) : '';
    previewImageUrl.value = `/api/widgets/${widgetId.value}/preview.png${bust}`;
  } catch {
    error.value = 'Failed to load widget';
  } finally {
    loading.value = false;
  }
}

onMounted(loadWidget);

// The router reuses this component when navigating between widget edit pages
// (e.g. after a clone), so reload when the id changes.
watch(widgetId, () => {
  loadWidget();
});

onUnmounted(() => {
  if (currentBlobUrl) {
    URL.revokeObjectURL(currentBlobUrl);
    currentBlobUrl = null;
  }
});

async function handleGeneratePreview() {
  if (!widget.value || !shellRef.value) return;
  previewing.value = true;
  error.value = '';
  try {
    const config = shellRef.value.buildFullConfig();
    const blob = await generateWidgetPreview(widgetId.value, config, previewSize.value);

    // Revoke the previous blob URL if any
    if (currentBlobUrl) {
      URL.revokeObjectURL(currentBlobUrl);
    }
    currentBlobUrl = URL.createObjectURL(blob);
    previewImageUrl.value = currentBlobUrl;
  } catch (err) {
    // A type form that refuses to build its config explains why; API failures
    // keep the generic text.
    error.value =
      err instanceof Error && !(err instanceof ApiError) && err.message
        ? err.message
        : 'Failed to generate preview';
  } finally {
    previewing.value = false;
  }
}

async function handleFetchData() {
  fetching.value = true;
  error.value = '';
  try {
    const w = await refreshWidgetData(widgetId.value);
    lastFetchedAt.value = w.lastFetchedAt;
    lastFetchStatus.value = w.lastFetchStatus;
    // Surface the new fetch outcome in the widget's event log.
    reloadEvents();
  } catch (err) {
    lastFetchStatus.value = 'error';
    let message = 'Failed to fetch widget data';
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      if (err.status < 500 && body?.error) {
        message = body.error;
      } else if (err.status === 502 && body?.error) {
        message = body.error;
      }
    }
    error.value = message;
    reloadEvents();
  } finally {
    fetching.value = false;
  }
}

async function handleClone() {
  error.value = '';
  try {
    const cloned = await cloneWidget(widgetId.value);
    await router.push(`/widgets/${cloned.id}/edit`);
    window.scrollTo({ top: 0 });
  } catch {
    error.value = 'Failed to clone widget';
  }
}

async function handleDelete() {
  const name = widget.value?.name ?? 'this widget';
  const ok = await confirm({
    title: 'Delete Widget',
    message: `Delete widget "${name}"?`,
    confirmLabel: 'Delete',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    await deleteWidget(widgetId.value);
    router.push('/widgets');
  } catch (err) {
    // Default to the generic "could not delete" copy. Only trust the backend's
    // `error` message for client errors (4xx, e.g. the 409 in-use case) — for a
    // genuine 500 the raw "Internal Server Error" text must never reach the
    // modal, so fall back to a friendly generic message.
    let message = 'Could not delete — please try again.';
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      if (err.status < 500 && body?.error) {
        message = body.error;
      }
    }
    await confirm({
      title: 'Cannot delete widget',
      message,
      variant: 'warning',
      acknowledgeOnly: true,
      confirmLabel: 'OK',
    });
  }
}
</script>

<template>
  <div class="container">
    <h1>Edit Widget</h1>

    <div v-if="loading">Loading...</div>
    <div v-else-if="error && !widget" class="error-msg">{{ error }}</div>
    <div v-else-if="typeError" class="error-msg">{{ typeError }}</div>

    <template v-else-if="widget">
      <WidgetFormShell
        ref="shellRef"
        :key="widgetId"
        v-slot="{ setTypeFormRef, onUpdateShowRefreshInterval }"
        :widget-id="widgetId"
        :widget-type="widget.type"
        :initial-name="widget.name"
        :initial-min-fetch-interval-minutes="widget.minFetchIntervalMinutes"
        :data-source="widget.dataSource"
        :daily-quota="widget.dailyQuota"
        @clone="handleClone"
        @delete="handleDelete"
      >
        <fieldset class="config-section">
          <legend>{{ WIDGET_TYPE_REGISTRY[widget.type]?.label }} Configuration</legend>
          <component
            :is="resolvedFormComponent"
            :ref="setTypeFormRef"
            :initial-config="parsedConfig"
            :widget-id="widgetId"
            @update:show-refresh-interval="onUpdateShowRefreshInterval"
          />
        </fieldset>

        <p v-if="showMonochromeAdvisory" class="advisory-text" data-testid="monochrome-advisory">
          &#x2139;&#xFE0F; On monochrome devices, dashboards render in black and white. Colors are
          converted automatically per the device's display profile at render time.
        </p>
      </WidgetFormShell>

      <div v-if="error" class="error-msg error-spaced">{{ error }}</div>

      <div v-if="canFetchData" class="fetch-section" data-testid="widget-fetch-section">
        <div class="fetch-header">
          <div class="fetch-meta">
            <span class="fetch-title">Data</span>
            <span class="fetch-status">
              Last fetched: {{ lastFetchedAt ? new Date(lastFetchedAt).toLocaleString() : 'never' }}
              <span
                v-if="lastFetchStatus"
                class="fetch-badge"
                :class="{
                  'fetch-badge-ok': lastFetchStatus === 'ok',
                  'fetch-badge-error': lastFetchStatus === 'error',
                }"
              >
                {{ formatFetchStatus(lastFetchStatus) }}
              </span>
            </span>
          </div>
          <button
            type="button"
            class="btn btn-secondary"
            :disabled="fetching"
            data-testid="widget-fetch-btn"
            @click="handleFetchData"
          >
            {{ fetching ? 'Fetching...' : 'Fetch data now' }}
          </button>
        </div>
      </div>

      <div class="preview-section">
        <div class="preview-header">
          <span class="preview-title">Preview</span>
          <div class="preview-controls">
            <AppSegmented
              v-model="previewSize"
              :options="previewSizeOptions"
              aria-label="Preview size"
              data-testid="widget-preview-size"
            />
            <button
              type="button"
              class="btn btn-secondary"
              :disabled="previewing"
              data-testid="widget-preview-btn"
              @click="handleGeneratePreview"
            >
              {{ previewing ? 'Generating...' : 'Generate Preview' }}
            </button>
          </div>
        </div>
        <div class="preview-box">
          <img
            :src="previewImageUrl"
            alt="Widget preview"
            class="preview-image"
            data-testid="widget-preview-image"
            @error="previewImageUrl = ''"
          />
          <span v-if="!previewImageUrl" class="preview-placeholder">No preview available</span>
        </div>
      </div>

      <div class="events-section">
        <EventLog
          :events="events"
          :loading="eventsLoading"
          show-refresh
          title="Recent events"
          subtitle="Trace events scoped to this widget."
          empty-text="No events for this widget."
          @refresh="reloadEvents"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.config-section {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-4);
  margin-top: var(--space-4);
}

.config-section legend {
  font-weight: 600;
  padding: 0 var(--space-2);
}

.advisory-text {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  margin-top: var(--space-2);
  padding: var(--space-2);
  background: var(--color-surface-alt);
  border-radius: var(--radius-md);
  border-left: 3px solid var(--color-border);
}

.error-spaced {
  margin-top: var(--space-2);
}

.events-section {
  margin-top: var(--space-5);
}

.fetch-section {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3) var(--space-4);
  margin-top: var(--space-4);
}

.fetch-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.fetch-meta {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.fetch-title {
  font-weight: 600;
}

.fetch-status {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

.fetch-badge {
  display: inline-block;
  margin-left: var(--space-2);
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  font-size: var(--font-xs);
  font-weight: 600;
  background: var(--color-surface-alt);
  color: var(--color-text);
}

.fetch-badge-ok {
  background: var(--color-success-bg, #e6f4ea);
  color: var(--color-success-text, #1e7e34);
}

.fetch-badge-error {
  background: var(--color-danger-bg, #fdecea);
  color: var(--color-danger-text, #b02a37);
}

/*
 * Preview surfaces (Req 2.6, design §3): the widget preview is a monochrome
 * rendered-output surface and stays fixed — it does NOT adopt theme tokens.
 * Only the surrounding section border/layout follows the theme.
 */
.preview-section {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
  margin-top: var(--space-4);
}

.preview-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.5rem;
  background: #f5f5f5;
  color: #1a1a1a;
}

.preview-title {
  font-weight: 600;
}

.preview-controls {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.preview-box {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.5rem;
  min-height: 150px;
  background: #fafafa;
}

.preview-image {
  max-width: 100%;
  max-height: 300px;
  border-radius: 4px;
  object-fit: contain;
}

.preview-placeholder {
  color: #999;
  font-style: italic;
}
</style>
