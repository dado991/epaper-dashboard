<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getSetupStatus, getMe, ApiError } from './api';
import AppLayout from './components/AppLayout.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';

const route = useRoute();
const router = useRouter();
const loading = ref(true);

const isBareRoute = computed(() => {
  return route.path.startsWith('/setup') || route.path.startsWith('/login');
});

onMounted(async () => {
  try {
    const { setupComplete } = await getSetupStatus();
    if (!setupComplete) {
      await router.replace('/setup');
      loading.value = false;
      return;
    }

    // Setup is complete, check auth
    try {
      await getMe();
      // Authenticated - if on setup or login, redirect to device list
      if (
        router.currentRoute.value.path === '/setup' ||
        router.currentRoute.value.path === '/login'
      ) {
        await router.replace('/');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        await router.replace('/login');
      }
    }
  } catch {
    // If setup status check fails, show login
    await router.replace('/login');
  } finally {
    loading.value = false;
  }
});
</script>

<template>
  <div id="app-root">
    <div v-if="loading" class="loading">Loading...</div>
    <template v-else>
      <router-view v-if="isBareRoute" />
      <AppLayout v-else />
    </template>
    <ConfirmDialog />
  </div>
</template>

<style>
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

body {
  font-family:
    system-ui,
    -apple-system,
    sans-serif;
  background: #fafafa;
  color: #1a1a1a;
  overflow: hidden;
}

#app-root {
  min-height: 100vh;
}

.loading {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100vh;
  font-size: 1.2rem;
  color: #666;
}

.container {
  max-width: 1100px;
  margin: 0 auto;
  padding: 2rem 1rem;
}

@media (max-width: 640px) {
  .container {
    padding: 1rem 0.75rem;
  }
}

/*
 * Wrap wide tables in `.table-wrap` so they scroll horizontally on narrow
 * screens instead of overflowing the viewport and pushing the layout sideways.
 */
.table-wrap {
  width: 100%;
  overflow-x: auto;
  -webkit-overflow-scrolling: touch;
}

.table-wrap table {
  min-width: 480px;
}

h1 {
  margin-bottom: 1.5rem;
  font-size: 1.5rem;
}

.form-group {
  margin-bottom: 1rem;
}

.form-group label {
  display: block;
  margin-bottom: 0.25rem;
  font-weight: 500;
  font-size: 0.9rem;
}

.form-group input,
.form-group select {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
}

.btn {
  padding: 0.5rem 1rem;
  border: 1px solid #333;
  border-radius: 4px;
  background: #333;
  color: #fff;
  cursor: pointer;
  font-size: 0.9rem;
}

.btn:hover {
  background: #555;
}

.btn-secondary {
  background: #fff;
  color: #333;
}

.btn-secondary:hover {
  background: #eee;
}

.btn-danger {
  background: #c0392b;
  border-color: #c0392b;
}

.btn-danger:hover {
  background: #e74c3c;
}

.error-msg {
  color: #c0392b;
  margin-bottom: 1rem;
  font-size: 0.9rem;
}

table {
  width: 100%;
  border-collapse: collapse;
  margin-top: 1rem;
}

th,
td {
  padding: 0.5rem;
  text-align: left;
  border-bottom: 1px solid #eee;
}

th {
  font-weight: 600;
  border-bottom: 2px solid #333;
}

.actions {
  display: flex;
  gap: 0.5rem;
}

/* Card grid layout */
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 1rem;
  margin-top: 1rem;
}

.card {
  border: 1px solid #e0e0e0;
  border-radius: 8px;
  padding: 1rem;
  background: #fff;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  transition: box-shadow 0.15s ease;
}

.card:hover {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
}

.card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.card-title {
  font-weight: 600;
  font-size: 1rem;
}

.card-meta {
  display: flex;
  gap: 0.75rem;
  font-size: 0.8rem;
  color: #555;
}

.meta-item {
  background: #f0f0f0;
  padding: 0.15rem 0.5rem;
  border-radius: 3px;
}

.meta-muted {
  background: none;
  color: #888;
}

.card-actions {
  display: flex;
  gap: 0.5rem;
  margin-top: auto;
  padding-top: 0.5rem;
  border-top: 1px solid #f0f0f0;
}

.badge {
  font-size: 0.7rem;
  padding: 0.15rem 0.5rem;
  border-radius: 3px;
  background: #e0e0e0;
  color: #333;
  text-transform: uppercase;
  font-weight: 500;
}

.badge-ok {
  background: #d4edda;
  color: #155724;
}

.badge-error {
  background: #f8d7da;
  color: #721c24;
}

.badge-pending {
  background: #fff3cd;
  color: #856404;
}
</style>
