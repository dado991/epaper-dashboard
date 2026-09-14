<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getMe, getServerTime, postLogout } from '../api';

const route = useRoute();
const router = useRouter();

const sidebarOpen = ref(false);
const username = ref('');
const serverTime = ref('');
const serverTimezone = ref('');
const serverOsTime = ref('');
const serverOsTimezone = ref('');
let timeInterval: ReturnType<typeof setInterval> | null = null;

const activeSection = computed(() => {
  const path = route.path;
  if (path.startsWith('/widgets')) return 'widgets';
  if (path.startsWith('/dashboards')) return 'dashboards';
  if (path.startsWith('/events')) return 'events';
  if (path.startsWith('/settings')) return 'settings';
  return 'devices';
});

const navItems = [
  { key: 'devices', label: 'Devices', path: '/' },
  { key: 'widgets', label: 'Widgets', path: '/widgets' },
  { key: 'dashboards', label: 'Dashboards', path: '/dashboards' },
  { key: 'events', label: 'Events', path: '/events' },
  { key: 'settings', label: 'Settings', path: '/settings' },
];

function openSidebar() {
  sidebarOpen.value = true;
}

function closeSidebar() {
  sidebarOpen.value = false;
}

function navigateTo(path: string) {
  router.push(path);
  closeSidebar();
}

async function handleLogout() {
  try {
    await postLogout();
  } catch {
    // Still redirect even if logout API fails
  }
  router.push('/login');
}

async function fetchServerTime() {
  try {
    const data = await getServerTime();
    serverTime.value = data.time;
    serverTimezone.value = data.timezone;
    serverOsTime.value = data.serverOsTime;
    serverOsTimezone.value = data.serverOsTimezone;
  } catch {
    // Silently ignore — time display is non-critical
  }
}

onMounted(async () => {
  try {
    const { username: name } = await getMe();
    username.value = name;
  } catch {
    router.push('/login');
  }
  await fetchServerTime();
  timeInterval = setInterval(fetchServerTime, 60_000);
});

onUnmounted(() => {
  if (timeInterval) clearInterval(timeInterval);
});
</script>

<template>
  <div class="app-layout">
    <!-- Mobile top bar -->
    <div class="topbar">
      <button class="hamburger-btn" @click="openSidebar" aria-label="Open navigation">
        &#9776;
      </button>
      <span class="topbar-title">ePaper Dashboard</span>
    </div>

    <!-- Backdrop (mobile only) -->
    <div
      v-if="sidebarOpen"
      class="sidebar-backdrop"
      @click="closeSidebar"
    ></div>

    <!-- Sidebar -->
    <aside class="sidebar" :class="{ open: sidebarOpen }">
      <div class="sidebar-header">
        <img src="/favicon.svg" alt="App icon" class="sidebar-logo" />
        <span class="sidebar-app-name">ePaper Dashboard</span>
      </div>

      <nav class="sidebar-nav">
        <a
          v-for="item in navItems"
          :key="item.key"
          class="nav-item"
          :class="{ active: activeSection === item.key }"
          href="#"
          @click.prevent="navigateTo(item.path)"
        >
          {{ item.label }}
        </a>
      </nav>

      <div v-if="serverTime" class="sidebar-server-time">
        <div class="time-row">
          <span class="time-row-label">Software time</span>
          <span class="time-row-value">{{ serverTime }}</span>
          <span class="time-row-tz">{{ serverTimezone }}</span>
        </div>
        <div class="time-row">
          <span class="time-row-label">Server time</span>
          <span class="time-row-value">{{ serverOsTime }}</span>
          <span class="time-row-tz">{{ serverOsTimezone }}</span>
        </div>
      </div>

      <div class="sidebar-user">
        <span class="sidebar-username">{{ username }}</span>
        <button class="btn btn-secondary btn-logout" @click="handleLogout">
          Logout
        </button>
      </div>
    </aside>

    <!-- Content area -->
    <main class="content-area">
      <router-view />
    </main>
  </div>
</template>

<style scoped>
.app-layout {
  display: flex;
  min-height: 100vh;
  min-height: 100dvh;
}

/* --- Sidebar --- */
.sidebar {
  width: 220px;
  background: #f8f9fa;
  border-right: 1px solid #e0e0e0;
  display: flex;
  flex-direction: column;
  height: 100vh;
  height: 100dvh;
  position: fixed;
  top: 0;
  left: 0;
  z-index: 1000;
  transform: translateX(-100%);
  transition: transform 0.2s ease;
}

.sidebar.open {
  transform: translateX(0);
}

.sidebar-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 1rem;
  border-bottom: 1px solid #e0e0e0;
}

.sidebar-logo {
  width: 32px;
  height: 32px;
}

.sidebar-app-name {
  font-weight: 600;
  font-size: 0.95rem;
  color: #1a1a1a;
}

/* --- Navigation --- */
.sidebar-nav {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 0.5rem 0;
}

.nav-item {
  display: block;
  padding: 0.6rem 1rem;
  text-decoration: none;
  color: #1a1a1a;
  font-size: 0.9rem;
  border-left: 3px solid transparent;
  transition: background 0.1s ease;
}

.nav-item:hover {
  background: #e9ecef;
}

.nav-item.active {
  background: #e9ecef;
  border-left-color: #333;
  font-weight: 500;
}

/* --- User section --- */
.sidebar-server-time {
  padding: 0.5rem 1rem;
  border-top: 1px solid #e0e0e0;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.time-row {
  display: flex;
  flex-direction: column;
  text-align: center;
  gap: 0.05rem;
}

.time-row-label {
  font-size: 0.6rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: #888;
}

.time-row-value {
  font-size: 0.85rem;
  font-weight: 600;
  color: #1a1a1a;
  font-variant-numeric: tabular-nums;
}

.time-row-tz {
  font-size: 0.6rem;
  color: #888;
}

.sidebar-user {
  padding: 1rem;
  border-top: 1px solid #e0e0e0;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.sidebar-username {
  font-size: 0.85rem;
  color: #555;
}

.btn-logout {
  width: 100%;
  font-size: 0.8rem;
  padding: 0.4rem 0.75rem;
}

/* --- Backdrop --- */
.sidebar-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.3);
  z-index: 999;
}

/* --- Top bar (mobile) --- */
.topbar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 56px;
  background: #fff;
  border-bottom: 1px solid #e0e0e0;
  display: flex;
  align-items: center;
  padding: 0 1rem;
  gap: 0.75rem;
  z-index: 998;
}

.hamburger-btn {
  background: none;
  border: none;
  font-size: 1.5rem;
  cursor: pointer;
  padding: 0.25rem;
  line-height: 1;
  color: #1a1a1a;
}

.topbar-title {
  font-weight: 600;
  font-size: 1rem;
  color: #1a1a1a;
}

/* --- Content area --- */
.content-area {
  flex: 1;
  overflow-y: auto;
  height: 100vh;
  height: 100dvh;
  padding-top: 56px;
  /* Avoid content hiding under the iOS home-indicator / notch. */
  padding-bottom: env(safe-area-inset-bottom);
  min-width: 0;
}

/* --- Desktop (≥768px) --- */
@media (min-width: 768px) {
  .sidebar {
    position: static;
    transform: none;
  }

  .topbar {
    display: none;
  }

  .sidebar-backdrop {
    display: none;
  }

  .content-area {
    margin-left: 0;
    padding-top: 0;
  }
}
</style>
