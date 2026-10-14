<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listDashboards, listLayouts, type Dashboard, type Layout } from '../api';
import { deviceCompatibilityLabel } from './dashboardFields';

const router = useRouter();
const dashboards = ref<Dashboard[]>([]);
const layouts = ref<Layout[]>([]);
const loading = ref(true);
const error = ref('');
const previewCacheBust = ref<Record<number, string>>({});

// Map layout id → display name so each card can label its layout (Flexible
// Layouts replaced the former `layoutTemplate` string with a `layoutId` ref).
const layoutNames = computed<Record<number, string>>(() =>
  Object.fromEntries(layouts.value.map((l) => [l.id, l.name])),
);

function layoutLabel(dashboard: Dashboard): string {
  return layoutNames.value[dashboard.layoutId] ?? `Layout #${dashboard.layoutId}`;
}

async function fetchDashboards() {
  try {
    const [dash, allLayouts] = await Promise.all([listDashboards(), listLayouts()]);
    dashboards.value = dash;
    layouts.value = allLayouts;
  } catch {
    error.value = 'Failed to load dashboards';
  } finally {
    loading.value = false;
  }
}

function openDashboard(id: number) {
  router.push(`/dashboards/${id}/edit`);
}

function previewUrl(dashboard: Dashboard): string {
  // Prefer a local post-regenerate override, else the persisted preview's
  // generatedAt (mirrors the Widgets list), so the thumbnail refreshes whenever
  // the backend regenerates it (on save or the post-restore pass).
  const bust = previewCacheBust.value[dashboard.id] ?? dashboard.previewGeneratedAt ?? undefined;
  return `/api/dashboards/${dashboard.id}/preview.png${bust ? '?t=' + encodeURIComponent(bust) : ''}`;
}

const previewHidden = ref<Record<number, boolean>>({});

function onPreviewError(event: Event) {
  const img = event.target as HTMLImageElement;
  const idMatch = img.src.match(/\/api\/dashboards\/(\d+)\/preview\.png/);
  if (idMatch) {
    previewHidden.value[Number(idMatch[1])] = true;
  }
}

onMounted(fetchDashboards);
</script>

<template>
  <div class="container">
    <div class="list-header">
      <h1>Dashboards</h1>
      <div class="actions">
        <button
          class="btn"
          @click="router.push('/dashboards/new')"
          data-testid="create-dashboard-btn"
        >
          + New Dashboard
        </button>
      </div>
    </div>

    <div v-if="error" class="error-msg">{{ error }}</div>
    <div v-if="loading">Loading dashboards...</div>

    <div v-else-if="dashboards.length > 0" class="card-grid" data-testid="dashboard-table">
      <div
        v-for="dashboard in dashboards"
        :key="dashboard.id"
        class="card card-clickable"
        role="button"
        tabindex="0"
        :aria-label="'Edit dashboard ' + dashboard.name"
        :data-testid="`dashboard-row-${dashboard.id}`"
        @click="openDashboard(dashboard.id)"
        @keydown.enter.prevent="openDashboard(dashboard.id)"
        @keydown.space.prevent="openDashboard(dashboard.id)"
      >
        <div class="card-preview">
          <img
            v-if="!previewHidden[dashboard.id]"
            :src="previewUrl(dashboard)"
            :alt="`Preview of ${dashboard.name}`"
            :key="previewCacheBust[dashboard.id] || 'initial'"
            class="preview-img"
            loading="lazy"
            @error="onPreviewError"
          />
          <span v-else class="meta-muted">No preview available</span>
        </div>

        <div class="card-header">
          <span class="card-title">{{ dashboard.name }}</span>
          <span class="badge">{{ deviceCompatibilityLabel(dashboard.orientation) }}</span>
        </div>

        <div class="card-meta">
          <span class="meta-item">{{ layoutLabel(dashboard) }}</span>
        </div>
      </div>
    </div>

    <p v-else class="empty-state">No dashboards yet. Create one to get started.</p>
  </div>
</template>

<style scoped>
.list-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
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
 * The dashboard preview thumbnail is a fixed monochrome/isolated surface
 * (design §3): its background stays a fixed neutral and does not consume theme
 * color tokens. The dividing border resolves to a token.
 */
.card-preview {
  border-bottom: 1px solid var(--color-border);
  margin: calc(-1 * var(--space-4)) calc(-1 * var(--space-4)) var(--space-3);
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  overflow: hidden;
  background: #f5f5f5;
  min-height: 80px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-img {
  width: 100%;
  height: auto;
  max-height: 180px;
  object-fit: contain;
  display: block;
}
</style>
