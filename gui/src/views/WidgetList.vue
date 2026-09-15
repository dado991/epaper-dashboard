<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listWidgets, deleteWidget, cloneWidget, type Widget } from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();
const widgets = ref<Widget[]>([]);
const loading = ref(true);
const error = ref('');
const previewFailed = ref<Record<number, boolean>>({});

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
  const ok = await confirm({
    title: 'Delete Widget',
    message: `Delete widget "${widget.name}"?`,
    confirmLabel: 'Delete',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    await deleteWidget(widget.id);
    widgets.value = widgets.value.filter((w) => w.id !== widget.id);
  } catch {
    error.value = 'Failed to delete widget. It may be in use by a dashboard.';
  }
}

async function handleClone(widget: Widget) {
  try {
    const cloned = await cloneWidget(widget.id);
    widgets.value.push(cloned);
  } catch {
    error.value = 'Failed to clone widget.';
  }
}

onMounted(async () => {
  await fetchWidgets();
});
</script>

<template>
  <div class="container">
    <div class="list-header">
      <h1>Widgets</h1>
      <div class="actions">
        <button class="btn" @click="router.push('/widgets/new')" data-testid="create-widget-btn">
          + New Widget
        </button>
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
            :src="`/api/widgets/${widget.id}/preview.png${widget.previewGeneratedAt ? '?t=' + encodeURIComponent(widget.previewGeneratedAt) : ''}`"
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
            @click="router.push(`/widgets/${widget.id}/edit`)"
            data-testid="edit-widget-btn"
          >
            Edit
          </button>
          <button
            class="btn btn-secondary"
            @click="handleClone(widget)"
            data-testid="clone-widget-btn"
          >
            Clone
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

    <p v-else class="empty-state">No widgets yet. Create one to get started.</p>
  </div>
</template>

<style scoped>
.list-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.badge-error {
  background: var(--color-badge-error-bg);
  color: var(--color-badge-error-text);
  font-weight: 600;
}

.badge-ok {
  background: var(--color-badge-ok-bg);
  color: var(--color-badge-ok-text);
}

.badge-fetching {
  background: var(--color-badge-pending-bg);
  color: var(--color-badge-pending-text);
}

.badge-pending {
  background: var(--color-badge-bg);
  color: var(--color-badge-text);
}

.fetch-error-note {
  color: var(--color-danger);
  font-size: var(--font-xs);
  margin-top: var(--space-1);
}

.empty-state {
  color: var(--color-text-muted);
  margin-top: var(--space-4);
}

/*
 * Widget preview surface (Req 2.6, design §3): the rendered widget preview is a
 * monochrome output surface and stays fixed — it does NOT adopt theme tokens.
 */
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
