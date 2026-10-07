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
  if (path.startsWith('/layouts')) return 'layouts';
  if (path.startsWith('/events')) return 'events';
  if (path.startsWith('/settings')) return 'settings';
  return 'devices';
});

const navItems = [
  { key: 'devices', label: 'Devices', path: '/' },
  { key: 'widgets', label: 'Widgets', path: '/widgets' },
  { key: 'dashboards', label: 'Dashboards', path: '/dashboards' },
  { key: 'layouts', label: 'Layouts', path: '/layouts' },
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
    <div v-if="sidebarOpen" class="sidebar-backdrop" @click="closeSidebar"></div>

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
        <button class="btn btn-secondary btn-logout" @click="handleLogout">Logout</button>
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
  background: var(--color-surface);
  border-right: 1px solid var(--color-border);
  display: flex;
  flex-direction: column;
  height: 100vh;
  height: 100dvh;
  /*
   * The sidebar is a bounded pinned panel; if its own content (nav + server
   * time + user/logout) exceeds a short viewport it scrolls internally. The
   * MAIN content relies on document scroll, not this box.
   */
  overflow-y: auto;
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
  border-bottom: 1px solid var(--color-border);
}

.sidebar-logo {
  width: 32px;
  height: 32px;
}

.sidebar-app-name {
  font-weight: 600;
  font-size: 0.95rem;
  color: var(--color-text);
}

/* --- Navigation --- */
.sidebar-nav {
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 0.5rem 0;
}

.nav-item {
  display: flex;
  align-items: center;
  min-height: var(--touch-min);
  padding: var(--space-2) var(--space-4);
  text-decoration: none;
  color: var(--color-text);
  font-size: var(--font-sm);
  border-left: 3px solid transparent;
  transition: background 0.1s ease;
}

.nav-item:hover {
  background: var(--color-surface-alt);
}

.nav-item.active {
  background: var(--color-surface-alt);
  border-left-color: var(--color-primary);
  font-weight: 500;
}

/* --- User section --- */
.sidebar-server-time {
  padding: 0.5rem 1rem;
  border-top: 1px solid var(--color-border);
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
  color: var(--color-text-muted);
}

.time-row-value {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--color-text);
  font-variant-numeric: tabular-nums;
}

.time-row-tz {
  font-size: 0.6rem;
  color: var(--color-text-muted);
}

.sidebar-user {
  padding: 1rem;
  border-top: 1px solid var(--color-border);
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
}

.sidebar-username {
  font-size: 0.85rem;
  color: var(--color-text-muted);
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

/* rgba backdrop kept as a fixed overlay scrim (no clean token); see design §1 */

/* --- Top bar (mobile) --- */
.topbar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 56px;
  background: var(--color-surface);
  border-bottom: 1px solid var(--color-border);
  display: flex;
  align-items: center;
  padding: 0 1rem;
  gap: 0.75rem;
  z-index: 998;
}

.hamburger-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: var(--touch-min);
  min-width: var(--touch-min);
  background: none;
  border: none;
  font-size: var(--font-xl);
  cursor: pointer;
  padding: var(--space-1);
  line-height: 1;
  color: var(--color-text);
}

.topbar-title {
  font-weight: 600;
  font-size: 1rem;
  color: var(--color-text);
}

/* --- Content area --- */
/*
 * Single document/window scroller (design §7): the content area grows with its
 * content so the document scrolls, NOT an inner overflow box. This keeps browser
 * "capture full page" screenshots, in-page find, and anchor navigation working.
 */
.content-area {
  flex: 1;
  padding-top: 56px;
  /* Avoid content hiding under the iOS home-indicator / notch. */
  padding-bottom: env(safe-area-inset-bottom);
  min-width: 0;
}

/* --- Desktop (≥768px) --- */
@media (min-width: 768px) {
  /*
   * Pin the sidebar (design §7): it stays fixed at full viewport height while
   * the window scrolls. It is already `position: fixed` in the base rule; here
   * we just slide it into view (transform: none).
   */
  .sidebar {
    transform: none;
  }

  .topbar {
    display: none;
  }

  .sidebar-backdrop {
    display: none;
  }

  /*
   * Clear the fixed sidebar with a left margin equal to its width; the content
   * then flows in normal document flow with the window as the scroller.
   */
  .content-area {
    margin-left: 220px;
    padding-top: 0;
  }
}
</style>
