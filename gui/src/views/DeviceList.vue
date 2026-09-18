<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listDevices, listDashboards, deleteDevice, type Device, type Dashboard } from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();
const devices = ref<Device[]>([]);
const dashboards = ref<Dashboard[]>([]);
const loading = ref(true);
const error = ref('');

const dashboardNameMap = computed(() => {
  const map = new Map<number, string>();
  for (const d of dashboards.value) {
    map.set(d.id, d.name);
  }
  return map;
});

function dashboardName(device: Device): string | null {
  if (!device.activeDashboardId) return null;
  return dashboardNameMap.value.get(device.activeDashboardId) ?? null;
}

async function fetchData() {
  try {
    const [devs, dashs] = await Promise.all([listDevices(), listDashboards()]);
    devices.value = devs;
    dashboards.value = dashs;
  } catch {
    error.value = 'Failed to load devices';
  } finally {
    loading.value = false;
  }
}

async function handleDelete(device: Device) {
  const ok = await confirm({
    title: 'Delete Device',
    message: `Delete device "${device.name}"?`,
    confirmLabel: 'Delete',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    await deleteDevice(device.id);
    devices.value = devices.value.filter((d) => d.id !== device.id);
  } catch {
    error.value = 'Failed to delete device';
  }
}

onMounted(fetchData);
</script>

<template>
  <div class="container">
    <div class="page-header">
      <h1>Devices</h1>
      <div class="actions">
        <button class="btn" @click="router.push('/devices/new')" data-testid="create-device-btn">
          + New Device
        </button>
      </div>
    </div>

    <div v-if="error" class="error-msg">{{ error }}</div>
    <div v-if="loading">Loading devices...</div>

    <div v-else-if="devices.length > 0" class="table-wrap">
      <table data-testid="device-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Dashboard</th>
            <th>Resolution</th>
            <th>Orientation</th>
            <th>Color Model</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="device in devices" :key="device.id" :data-testid="`device-row-${device.id}`">
            <td>{{ device.name }}</td>
            <td>
              <span v-if="dashboardName(device)">{{ dashboardName(device) }}</span>
              <span v-else class="meta-muted">None</span>
            </td>
            <td>{{ device.resolutionWidth }}x{{ device.resolutionHeight }}</td>
            <td>{{ device.orientation }}</td>
            <td>{{ device.colorModel }}</td>
            <td class="actions">
              <button
                class="btn btn-secondary"
                @click="router.push(`/devices/${device.id}/edit`)"
                data-testid="edit-device-btn"
              >
                Edit
              </button>
              <button
                class="btn btn-danger"
                @click="handleDelete(device)"
                data-testid="delete-device-btn"
              >
                Delete
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <p v-else class="empty-state">No devices yet. Create one to get started.</p>
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.meta-muted {
  color: var(--color-text-muted);
  font-style: italic;
}

.empty-state {
  color: var(--color-text-muted);
  margin-top: var(--space-4);
}
</style>
