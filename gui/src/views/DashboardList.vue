<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listDashboards, deleteDashboard, type Dashboard } from '../api';

const router = useRouter();
const dashboards = ref<Dashboard[]>([]);
const loading = ref(true);
const error = ref('');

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
  if (!confirm(`Delete dashboard "${dashboard.name}"?`)) return;
  try {
    await deleteDashboard(dashboard.id);
    dashboards.value = dashboards.value.filter((d) => d.id !== dashboard.id);
  } catch {
    error.value = 'Failed to delete dashboard. It may be assigned to a device.';
  }
}

onMounted(fetchDashboards);
</script>

<template>
  <div class="container">
    <div style="display: flex; justify-content: space-between; align-items: center">
      <h1>Dashboards</h1>
      <div class="actions">
        <button class="btn" @click="router.push('/dashboards/new')" data-testid="create-dashboard-btn">
          + New Dashboard
        </button>
        <button class="btn btn-secondary" @click="router.push('/')">Devices</button>
        <button class="btn btn-secondary" @click="router.push('/widgets')">Widgets</button>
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
        <div class="card-header">
          <span class="card-title">{{ dashboard.name }}</span>
          <span class="badge">{{ dashboard.colorMode }}</span>
        </div>

        <div class="card-meta">
          <span class="meta-item">{{ dashboard.layoutTemplate }}</span>
          <span class="meta-item">{{ dashboard.resolutionWidth }}x{{ dashboard.resolutionHeight }}</span>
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
            class="btn btn-danger"
            @click="handleDelete(dashboard)"
            data-testid="delete-dashboard-btn"
          >
            Delete
          </button>
        </div>
      </div>
    </div>

    <p v-else style="color: #666; margin-top: 1rem">
      No dashboards yet. Create one to get started.
    </p>
  </div>
</template>
