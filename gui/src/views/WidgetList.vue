<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listWidgets, type Widget } from '../api';

const router = useRouter();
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

/**
 * Renders a remote widget's minimum fetch interval. `0` means no floor — the
 * widget fetches on every render — shown as "No limit"; otherwise "Min X"
 * (e.g. "Min 15 min", "Min 1h 30m") (Req 3.6).
 */
function formatMinFetch(minutes: number): string {
  if (minutes <= 0) return 'No limit';
  if (minutes < 60) return `Min ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `Min ${h}h ${m}m` : `Min ${h}h`;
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

function openWidget(id: number) {
  router.push(`/widgets/${id}/edit`);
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
        class="card card-clickable"
        role="button"
        tabindex="0"
        :aria-label="'Edit widget ' + widget.name"
        :data-testid="`widget-row-${widget.id}`"
        @click="openWidget(widget.id)"
        @keydown.enter.prevent="openWidget(widget.id)"
        @keydown.space.prevent="openWidget(widget.id)"
      >
        <div class="card-header">
          <span class="card-title">{{ widget.name }}</span>
          <span v-if="widget.dataSource === 'static'" class="badge badge-static">static</span>
          <span v-else-if="widget.dataSource === 'computed'" class="badge badge-static"
            >computed</span
          >
          <span v-else class="badge" :class="'badge-' + (widget.lastFetchStatus || 'pending')">
            {{ widget.lastFetchStatus || 'pending' }}
          </span>
        </div>

        <div
          v-if="widget.dataSource === 'remote' && widget.lastFetchStatus === 'error'"
          class="fetch-error-note"
        >
          ⚠️ Last fetch failed. Check widget configuration or URL.
        </div>

        <div class="card-meta">
          <span class="meta-item">{{ widget.type }}</span>
          <span v-if="widget.dataSource === 'remote'" class="meta-item">
            {{ formatMinFetch(widget.minFetchIntervalMinutes) }}
          </span>
        </div>

        <div v-if="widget.dataSource === 'remote'" class="card-meta">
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

.badge-static {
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

.card-clickable {
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease,
    transform 0.15s ease;
}

.card-clickable:hover {
  border-color: var(--color-primary);
  box-shadow:
    0 4px 14px rgba(0, 0, 0, 0.12),
    0 0 0 2px var(--color-primary);
  transform: translateY(-2px);
}

.card-clickable:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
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
