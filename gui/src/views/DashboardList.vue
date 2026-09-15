<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listDashboards, deleteDashboard, cloneDashboard, type Dashboard } from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();
const dashboards = ref<Dashboard[]>([]);
const loading = ref(true);
const error = ref('');
const previewCacheBust = ref<Record<number, string>>({});

async function fetchDashboards() {
  try {
    dashboards.value = await listDashboards();
  } catch {
    error.value = 'Failed to load dashboards';
  } finally {
    loading.value = false;
  }
}

async function handleDelete(dashboard: Dashboard) {
  const ok = await confirm({
    title: 'Delete Dashboard',
    message: `Delete dashboard "${dashboard.name}"?`,
    confirmLabel: 'Delete',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    await deleteDashboard(dashboard.id);
    dashboards.value = dashboards.value.filter((d) => d.id !== dashboard.id);
  } catch {
    error.value = 'Failed to delete dashboard. It may be assigned to a device.';
  }
}

async function handleClone(dashboard: Dashboard) {
  try {
    const cloned = await cloneDashboard(dashboard.id);
    dashboards.value.push(cloned);
  } catch {
    error.value = 'Failed to clone dashboard.';
  }
}

function previewUrl(id: number): string {
  const bust = previewCacheBust.value[id];
  return `/api/dashboards/${id}/preview.png${bust ? '?t=' + encodeURIComponent(bust) : ''}`;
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
        class="card"
        :data-testid="`dashboard-row-${dashboard.id}`"
      >
        <div class="card-preview">
          <img
            v-if="!previewHidden[dashboard.id]"
            :src="previewUrl(dashboard.id)"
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
          <span class="badge">{{ dashboard.colorMode }}</span>
        </div>

        <div class="card-meta">
          <span class="meta-item">{{ dashboard.layoutTemplate }}</span>
          <span class="meta-item"
            >{{ dashboard.resolutionWidth }}x{{ dashboard.resolutionHeight }}</span
          >
        </div>

        <div class="card-actions">
          <button
            class="btn btn-secondary"
            @click="router.push(`/dashboards/${dashboard.id}/edit`)"
            data-testid="edit-dashboard-btn"
          >
            Edit
          </button>
          <button
            class="btn btn-secondary"
            @click="handleClone(dashboard)"
            data-testid="clone-dashboard-btn"
          >
            Clone
          </button>
          <button
            class="btn btn-danger"
            @click="handleDelete(dashboard)"
            data-testid="delete-dashboard-btn"
          >
            Delete
          </button>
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
