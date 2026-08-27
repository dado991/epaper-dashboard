<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { listDevices, deleteDevice, type Device } from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();
const devices = ref<Device[]>([]);
const loading = ref(true);
const error = ref('');

async function fetchDevices() {
  try {
    devices.value = await listDevices();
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

onMounted(fetchDevices);
</script>

<template>
  <div class="container">
    <div style="display: flex; justify-content: space-between; align-items: center">
      <h1>Devices</h1>
      <div class="actions">
        <button class="btn" @click="router.push('/devices/new')" data-testid="create-device-btn">
          + New Device
        </button>
      </div>
    </div>

    <div v-if="error" class="error-msg">{{ error }}</div>
    <div v-if="loading">Loading devices...</div>

    <table v-else-if="devices.length > 0" data-testid="device-table">
      <thead>
        <tr>
          <th>Name</th>
          <th>Resolution</th>
          <th>Orientation</th>
          <th>Color Mode</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="device in devices" :key="device.id" :data-testid="`device-row-${device.id}`">
          <td>{{ device.name }}</td>
          <td>{{ device.resolutionWidth }}x{{ device.resolutionHeight }}</td>
          <td>{{ device.orientation }}</td>
          <td>{{ device.colorMode }}</td>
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

    <p v-else style="color: #666; margin-top: 1rem">
      No devices yet. Create one to get started.
    </p>
  </div>
</template>
