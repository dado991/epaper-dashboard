<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listWidgets, deleteWidget, type Widget } from '../api';

const router = useRouter();
const widgets = ref<Widget[]>([]);
const loading = ref(true);
const error = ref('');

async function fetchWidgets() {
  try {
    widgets.value = await listWidgets();
  } catch {
    error.value = 'Failed to load widgets';
  } finally {
    loading.value = false;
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

onMounted(fetchWidgets);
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

    <table v-else-if="widgets.length > 0" data-testid="widget-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Type</th>
          <th>Refresh</th>
          <th>Status</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="widget in widgets" :key="widget.id" :data-testid="`widget-row-${widget.id}`">
          <td>{{ widget.name }}</td>
          <td>{{ widget.type }}</td>
          <td>{{ widget.refreshIntervalSeconds }}s</td>
          <td>{{ widget.lastFetchStatus || 'pending' }}</td>
          <td class="actions">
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
          </td>
        </tr>
      </tbody>
    </table>

    <p v-else style="color: #666; margin-top: 1rem">
      No widgets yet. Create one to get started.
    </p>
  </div>
</template>
