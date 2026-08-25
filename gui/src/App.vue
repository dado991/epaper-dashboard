<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { getSetupStatus, getMe, ApiError } from './api';

const router = useRouter();
const loading = ref(true);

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
      if (router.currentRoute.value.path === '/setup' || router.currentRoute.value.path === '/login') {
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
    <router-view v-else />
  </div>
</template>

<style>
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

body {
  font-family: system-ui, -apple-system, sans-serif;
  background: #fafafa;
  color: #1a1a1a;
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
  max-width: 720px;
  margin: 0 auto;
  padding: 2rem 1rem;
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
</style>
