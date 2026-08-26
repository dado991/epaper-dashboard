<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listWidgets, deleteWidget, previewWidgetData, refreshWidget, type Widget } from '../api';

const router = useRouter();
const widgets = ref<Widget[]>([]);
const loading = ref(true);
const error = ref('');
const previews = ref<Record<number, string>>({});
const refreshing = ref<Record<number, boolean>>({});

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return 'Never';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatRefresh(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

async function fetchWidgets() {
  try {
    widgets.value = await listWidgets();
  } catch {
    error.value = 'Failed to load widgets';
  } finally {
    loading.value = false;
  }
}

async function loadPreview(widget: Widget) {
  try {
    const result = await previewWidgetData(widget.id);
    // Generate a simple text preview from the data
    const data = result.data;
    if (data && typeof data === 'object') {
      const json = JSON.stringify(data, null, 2);
      previews.value[widget.id] = json.slice(0, 200);
    } else if (typeof data === 'string') {
      previews.value[widget.id] = data.slice(0, 200);
    }
  } catch {
    previews.value[widget.id] = '(preview unavailable)';
  }
}

async function handleDelete(widget: Widget) {
  if (!confirm(`Delete widget "${widget.name}"?`)) return;
  try {
    await deleteWidget(widget.id);
    widgets.value = widgets.value.filter((w) => w.id !== widget.id);
  } catch {
    error.value = 'Failed to delete widget. It may be in use by a dashboard.';
  }
}

async function handleRefresh(widget: Widget) {
  refreshing.value[widget.id] = true;
  try {
    const updated = await refreshWidget(widget.id);
    const idx = widgets.value.findIndex((w) => w.id === widget.id);
    if (idx >= 0) widgets.value[idx] = updated;
    await loadPreview(updated);
  } catch {
    error.value = `Failed to refresh widget "${widget.name}"`;
  } finally {
    refreshing.value[widget.id] = false;
  }
}

onMounted(async () => {
  await fetchWidgets();
  // Load previews for each widget in the background
  for (const w of widgets.value) {
    loadPreview(w);
  }
});
</script>

<template>
  <div class="container">
    <div style="display: flex; justify-content: space-between; align-items: center">
      <h1>Widgets</h1>
      <div class="actions">
        <button class="btn" @click="router.push('/widgets/new')" data-testid="create-widget-btn">
          + New Widget
        </button>
        <button class="btn btn-secondary" @click="router.push('/')">Devices</button>
        <button class="btn btn-secondary" @click="router.push('/dashboards')">Dashboards</button>
      </div>
    </div>

    <div v-if="error" class="error-msg">{{ error }}</div>
    <div v-if="loading">Loading widgets...</div>

    <div v-else-if="widgets.length > 0" class="card-grid" data-testid="widget-table">
      <div
        v-for="widget in widgets"
        :key="widget.id"
        class="card"
        :data-testid="`widget-row-${widget.id}`"
      >
        <div class="card-header">
          <span class="card-title">{{ widget.name }}</span>
          <span class="badge" :class="'badge-' + (widget.lastFetchStatus || 'pending')">
            {{ widget.lastFetchStatus || 'pending' }}
          </span>
        </div>

        <div class="card-meta">
          <span class="meta-item">{{ widget.type }}</span>
          <span class="meta-item">Every {{ formatRefresh(widget.refreshIntervalMinutes) }}</span>
        </div>

        <div class="card-meta">
          <span class="meta-item meta-muted">Updated: {{ timeAgo(widget.lastFetchedAt) }}</span>
        </div>

        <div class="card-preview">
          <pre v-if="previews[widget.id]">{{ previews[widget.id] }}</pre>
          <span v-else class="meta-muted">Loading preview...</span>
        </div>

        <div class="card-actions">
          <button
            class="btn btn-secondary"
            @click="handleRefresh(widget)"
            :disabled="refreshing[widget.id]"
            data-testid="refresh-widget-btn"
          >
            {{ refreshing[widget.id] ? 'Refreshing...' : 'Refresh' }}
          </button>
          <button
            class="btn btn-secondary"
            @click="router.push(`/widgets/${widget.id}/edit`)"
            data-testid="edit-widget-btn"
          >
            Edit
          </button>
          <button
            class="btn btn-danger"
            @click="handleDelete(widget)"
            data-testid="delete-widget-btn"
          >
            Delete
          </button>
        </div>
      </div>
    </div>

    <p v-else style="color: #666; margin-top: 1rem">
      No widgets yet. Create one to get started.
    </p>
  </div>
</template>

<style scoped>
.card-preview {
  background: #f5f5f5;
  border-radius: 4px;
  padding: 0.5rem;
  margin-top: 0.5rem;
  min-height: 3rem;
  max-height: 6rem;
  overflow: hidden;
}

.card-preview pre {
  margin: 0;
  font-size: 0.7rem;
  line-height: 1.3;
  white-space: pre-wrap;
  word-break: break-all;
  color: #555;
}
</style>
