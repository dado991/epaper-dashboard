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

    <table v-else-if="dashboards.length > 0" data-testid="dashboard-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Layout</th>
          <th>Resolution</th>
          <th>Color Mode</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="dashboard in dashboards" :key="dashboard.id" :data-testid="`dashboard-row-${dashboard.id}`">
          <td>{{ dashboard.name }}</td>
          <td>{{ dashboard.layoutTemplate }}</td>
          <td>{{ dashboard.resolutionWidth }}x{{ dashboard.resolutionHeight }}</td>
          <td>{{ dashboard.colorMode }}</td>
          <td class="actions">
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
          </td>
        </tr>
      </tbody>
    </table>

    <p v-else style="color: #666; margin-top: 1rem">
      No dashboards yet. Create one to get started.
    </p>
  </div>
</template>
