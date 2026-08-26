<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listWidgets, deleteWidget, refreshWidget, type Widget } from '../api';

const router = useRouter();
const widgets = ref<Widget[]>([]);
const loading = ref(true);
const error = ref('');
const previewFailed = ref<Record<number, boolean>>({});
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

function onPreviewError(widget: Widget) {
  previewFailed.value[widget.id] = true;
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
    // Clear preview failure state so it reloads
    delete previewFailed.value[widget.id];
  } catch {
    error.value = `Failed to refresh widget "${widget.name}"`;
  } finally {
    refreshing.value[widget.id] = false;
  }
}

onMounted(async () => {
  await fetchWidgets();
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

        <div v-if="widget.lastFetchStatus === 'error'" class="fetch-error-note">
          ⚠️ Last fetch failed. Check widget configuration or URL.
        </div>

        <div class="card-meta">
          <span class="meta-item">{{ widget.type }}</span>
          <span class="meta-item">Every {{ formatRefresh(widget.refreshIntervalMinutes) }}</span>
        </div>

        <div class="card-meta">
          <span class="meta-item meta-muted">Updated: {{ timeAgo(widget.lastFetchedAt) }}</span>
        </div>

        <div class="card-preview">
          <img
            v-if="!previewFailed[widget.id]"
            :src="`/api/widgets/${widget.id}/preview.png`"
            :alt="`Preview of ${widget.name}`"
            class="preview-image"
            loading="lazy"
            @error="onPreviewError(widget)"
          />
          <span v-else class="meta-muted">No preview available</span>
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
.badge-error {
  background: #ffebee;
  color: #c62828;
  font-weight: 600;
}

.badge-ok {
  background: #e8f5e9;
  color: #2e7d32;
}

.badge-fetching {
  background: #fff3e0;
  color: #e65100;
}

.badge-pending {
  background: #f5f5f5;
  color: #666;
}

.fetch-error-note {
  color: #c62828;
  font-size: 0.8rem;
  margin-top: 0.25rem;
}

.card-preview {
  background: #f5f5f5;
  border-radius: 4px;
  padding: 0.5rem;
  margin-top: 0.5rem;
  min-height: 3rem;
  max-height: 6rem;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-image {
  max-width: 100%;
  max-height: 80px;
  border-radius: 4px;
  object-fit: contain;
}
</style>
