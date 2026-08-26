<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { getWidget } from '../api';
import { WIDGET_TYPE_REGISTRY } from '../components/widgets/index';
import WidgetFormShell from '../components/widgets/WidgetFormShell.vue';

const route = useRoute();
const widgetId = Number(route.params.id);

const widget = ref<{ name: string; type: string; refreshIntervalMinutes: number } | null>(null);
const parsedConfig = ref<Record<string, unknown>>({});
const loading = ref(true);
const error = ref('');
const previewHtml = ref('');
const showPreview = ref(false);
const previewing = ref(false);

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
  } catch {
    error.value = 'Failed to load widget';
  } finally {
    loading.value = false;
  }
});

async function handlePreview() {
  if (!widget.value || !shellRef.value) return;
  previewing.value = true;
  previewHtml.value = '';
  error.value = '';
  try {
    const config = shellRef.value.buildFullConfig();
    const res = await fetch('/api/widgets/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ type: widget.value.type, config, widgetId }),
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
        :initial-conversion-mode="(parsedConfig.conversionMode as string) || 'threshold'"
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

        <p
          v-if="showMonochromeAdvisory"
          class="advisory-text"
          data-testid="monochrome-advisory"
        >
          &#x2139;&#xFE0F; Dashboards render in monochrome. Text color will be converted to black or white based on the conversion mode above.
        </p>
      </WidgetFormShell>

      <div v-if="error" class="error-msg" style="margin-top: 0.5rem">{{ error }}</div>

      <div class="preview-actions" style="margin-top: 0.5rem">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="previewing"
          data-testid="widget-preview-btn"
          @click="handlePreview"
        >
          {{ previewing ? 'Loading...' : 'Preview' }}
        </button>
      </div>

      <div v-if="showPreview" class="preview-modal">
        <div class="preview-header">
          <span>Widget Preview</span>
          <button class="btn btn-secondary" @click="showPreview = false">Close</button>
        </div>
        <iframe :srcdoc="previewHtml" class="preview-iframe" sandbox="allow-same-origin"></iframe>
      </div>
    </template>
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

.advisory-text {
  color: #666;
  font-size: 0.85rem;
  margin-top: 0.5rem;
  padding: 0.5rem;
  background: #f9f9f9;
  border-radius: 4px;
  border-left: 3px solid #ccc;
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
</style>
