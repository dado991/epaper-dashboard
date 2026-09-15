<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute } from 'vue-router';
import { getWidget, generateWidgetPreview, type EventQuery } from '../api';
import { WIDGET_TYPE_REGISTRY } from '../components/widgets/index';
import WidgetFormShell from '../components/widgets/WidgetFormShell.vue';
import { useEventLog } from '../composables/useEventLog';
import EventLog from '../components/EventLog.vue';

const route = useRoute();
const widgetId = Number(route.params.id);

// Entity-scoped event log for this widget
const eventQuery = ref<EventQuery>({ widgetId });
const { events, loading: eventsLoading, reload: reloadEvents } = useEventLog(eventQuery);

const widget = ref<{ name: string; type: string; refreshIntervalMinutes: number } | null>(null);
const parsedConfig = ref<Record<string, unknown>>({});
const loading = ref(true);
const error = ref('');
const previewing = ref(false);

/** URL for the preview image: starts as the persisted preview, replaced by Generate Preview blob */
const previewImageUrl = ref('');
/** Track blob URLs so we can revoke them on cleanup */
let currentBlobUrl: string | null = null;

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

onMounted(async () => {
  try {
    const w = await getWidget(widgetId);
    widget.value = { name: w.name, type: w.type, refreshIntervalMinutes: w.refreshIntervalMinutes };
    const cfg = typeof w.config === 'string' ? JSON.parse(w.config) : w.config;
    parsedConfig.value = cfg || {};

    // Show the persisted preview by default (with cache-busting)
    const bust = w.previewGeneratedAt ? '?t=' + encodeURIComponent(w.previewGeneratedAt) : '';
    previewImageUrl.value = `/api/widgets/${widgetId}/preview.png${bust}`;
  } catch {
    error.value = 'Failed to load widget';
  } finally {
    loading.value = false;
  }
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
    const blob = await generateWidgetPreview(widgetId, config);

    // Revoke the previous blob URL if any
    if (currentBlobUrl) {
      URL.revokeObjectURL(currentBlobUrl);
    }
    currentBlobUrl = URL.createObjectURL(blob);
    previewImageUrl.value = currentBlobUrl;
  } catch {
    error.value = 'Failed to generate preview';
  } finally {
    previewing.value = false;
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
        v-slot="{ setTypeFormRef, onUpdateShowRefreshInterval }"
        :widget-id="widgetId"
        :widget-type="widget.type"
        :initial-name="widget.name"
        :initial-refresh-interval-minutes="widget.refreshIntervalMinutes"
        :initial-conversion-mode="(parsedConfig.conversionMode as string) || 'dither'"
        :initial-threshold-value="(parsedConfig.thresholdValue as number) || 128"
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
          &#x2139;&#xFE0F; Dashboards render in monochrome. Text color will be converted to black or
          white based on the conversion mode above.
        </p>
      </WidgetFormShell>

      <div v-if="error" class="error-msg error-spaced">{{ error }}</div>

      <div class="preview-section">
        <div class="preview-header">
          <span class="preview-title">Preview</span>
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
