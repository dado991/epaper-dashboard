<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getSetupStatus, getMe, ApiError } from './api';
import { useTheme } from './composables/useTheme';
import AppLayout from './components/AppLayout.vue';
import ConfirmDialog from './components/ConfirmDialog.vue';

const route = useRoute();
const router = useRouter();
const loading = ref(true);
const { initFromSettings } = useTheme();

const isBareRoute = computed(() => {
  return (
    route.path.startsWith('/setup') ||
    route.path.startsWith('/login') ||
    route.path.startsWith('/restore')
  );
});

onMounted(async () => {
  try {
    // Apply the persisted theme before routed content renders (Req 2.4).
    // initFromSettings catches settings-absent/load-failure internally and
    // falls back to prefers-color-scheme / light, so it never blocks the app.
    await initFromSettings();

    const { setupComplete, reason } = await getSetupStatus();
    if (!setupComplete) {
      // Post-restore (settings present, admin password missing) → the
      // credentials-only page. A genuine fresh install → the full wizard.
      await router.replace(reason === 'credentials-required' ? '/setup/credentials' : '/setup');
      loading.value = false;
      return;
    }

    // Setup is complete, check auth
    try {
      await getMe();
      // Authenticated - if on setup or login, redirect to device list
      const path = router.currentRoute.value.path;
      if (path === '/setup' || path === '/setup/credentials' || path === '/login') {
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
/*
 * Two-tier design-token system (design §1).
 *
 * Tier 1 — primitive palette: raw, theme-independent values. Internal only;
 * components MUST NOT reference these directly, only the Tier-2 semantic tokens.
 *
 * Tier 2 — semantic tokens: what components reference. Light values live on
 * `:root`; dark values override only the semantic tier under
 * `[data-theme='dark']` on <html>. Theming is driven entirely by the
 * `data-theme` attribute (set from the persisted Settings value); we do NOT
 * use `prefers-color-scheme` as a live CSS media query here.
 */
:root {
  /* Tier 1 — primitive palette (Neutral Gray (active), ~75% charcoal primary, §2) */
  --slate-50: #f7f9fb;
  --slate-100: #eef2f6;
  --slate-200: #dbe3ea;
  --slate-600: #475569;
  --slate-700: #334155;
  --slate-900: #0f172a;
  --red-600: #dc2626;
  --green-600: #16a34a;
  --amber-500: #d97706;

  /* Tier 2 — semantic tokens (light; dark overrides below) */
  --color-bg: #f5f5f5;
  --color-surface: #ffffff;
  --color-surface-alt: #ebebeb;
  --color-text: #1a1a1a;
  --color-text-muted: #595959;
  --color-border: #d4d4d4;
  --color-primary: #404040; /* ~75% gray charcoal */
  --color-primary-hover: #2b2b2b;
  --color-on-primary: #ffffff;
  --color-danger: #dc2626;
  --color-success: #16a34a;
  --color-warning: #d97706;

  /* status/badge variants (replace .badge-ok/.badge-error/.badge-pending) */
  --color-badge-bg: var(--slate-200);
  --color-badge-text: var(--slate-700);
  --color-badge-ok-bg: #d4f3df;
  --color-badge-ok-text: #0f5132;
  --color-badge-error-bg: #fbdcdc;
  --color-badge-error-text: #842029;
  --color-badge-pending-bg: #fdf0cf;
  --color-badge-pending-text: #7a5b00;

  /* spacing scale */
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-5: 1.5rem;
  --space-6: 2rem;

  /* radii */
  --radius-sm: 3px;
  --radius-md: 6px;
  --radius-lg: 8px;

  /* font sizes */
  --font-xs: 0.7rem;
  --font-sm: 0.85rem;
  --font-md: 1rem;
  --font-lg: 1.25rem;
  --font-xl: 1.5rem;

  /* touch */
  --touch-min: 44px;
}

[data-theme='dark'] {
  --color-bg: #171717;
  --color-surface: #242424;
  --color-surface-alt: #2e2e2e;
  --color-text: #ededed;
  --color-text-muted: #a3a3a3;
  --color-border: #3d3d3d;
  --color-primary: #a3a3a3; /* light gray so the accent is visible on dark */
  --color-primary-hover: #c4c4c4;
  --color-on-primary: #171717;
  --color-danger: #f87171;
  --color-success: #4ade80;
  --color-warning: #fbbf24;
  --color-badge-bg: #33445c;
  --color-badge-text: #cbd5e1;
  --color-badge-ok-bg: #14532d;
  --color-badge-ok-text: #bbf7d0;
  --color-badge-error-bg: #4c1d1d;
  --color-badge-error-text: #fecaca;
  --color-badge-pending-bg: #422f06;
  --color-badge-pending-text: #fde68a;
}

/*
 * Palette selection for REVIEW CHECKPOINT (Task 1.2, design §2).
 *
 * Palette A ("Neutral Gray", active) is active by DEFAULT — its values
 * live on `:root` / `[data-theme='dark']` above. To compare the alternatives
 * during review, set `data-palette` on <html>:
 *
 *   document.documentElement.setAttribute('data-palette', 'b'); // Neutral + Indigo
 *   document.documentElement.setAttribute('data-palette', 'c'); // Warm Gray + Amber
 *   document.documentElement.removeAttribute('data-palette');    // back to Palette A
 *
 * These overrides touch ONLY the Tier-2 semantic-token values (design §1); the
 * Tier-1 primitives and all structural CSS stay stable. Dark variants combine
 * with `[data-theme='dark']`. Palette A remains the default when no
 * `data-palette` is set.
 */

/* Palette B — "Neutral + Indigo" (light) */
[data-palette='b'] {
  --color-bg: #f6f7f9;
  --color-surface: #ffffff;
  --color-surface-alt: #eef0f3;
  --color-text: #111827;
  --color-text-muted: #4b5563;
  --color-border: #e2e5ea;
  --color-primary: #4f46e5;
  --color-primary-hover: #6366f1;
  --color-on-primary: #ffffff;
  --color-danger: #dc2626;
  --color-success: #15803d;
  --color-warning: #b45309;
}

/* Palette B — "Neutral + Indigo" (dark) */
[data-palette='b'][data-theme='dark'] {
  --color-bg: #111827;
  --color-surface: #1f2937;
  --color-surface-alt: #2a3646;
  --color-text: #e5e7eb;
  --color-text-muted: #9ca3af;
  --color-border: #374151;
  --color-primary: #818cf8;
  --color-primary-hover: #a5b4fc;
  --color-on-primary: #111827;
  --color-danger: #f87171;
  --color-success: #4ade80;
  --color-warning: #fbbf24;
}

/* Palette C — "Warm Gray + Amber" (light) */
[data-palette='c'] {
  --color-bg: #faf9f7;
  --color-surface: #ffffff;
  --color-surface-alt: #f2efea;
  --color-text: #1c1917;
  --color-text-muted: #57534e;
  --color-border: #e7e2dc;
  --color-primary: #b45309;
  --color-primary-hover: #d97706;
  --color-on-primary: #ffffff;
  --color-danger: #dc2626;
  --color-success: #15803d;
  --color-warning: #a16207;
}

/* Palette C — "Warm Gray + Amber" (dark) */
[data-palette='c'][data-theme='dark'] {
  --color-bg: #1c1917;
  --color-surface: #292524;
  --color-surface-alt: #35302b;
  --color-text: #f5f0ea;
  --color-text-muted: #a8a29e;
  --color-border: #44403c;
  --color-primary: #fbbf24;
  --color-primary-hover: #fcd34d;
  --color-on-primary: #231a0a;
  --color-danger: #f87171;
  --color-success: #4ade80;
  --color-warning: #facc15;
}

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
  background: var(--color-bg);
  color: var(--color-text);
}

#app-root {
  min-height: 100vh;
  min-height: 100dvh;
}

.loading {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100vh;
  font-size: 1.2rem;
  color: var(--color-text-muted);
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

/*
 * A <fieldset> defaults to `min-width: min-content`, so it grows to fit its
 * widest child (a long <select> option, a button row) and pushes the page
 * sideways on a phone. Let it shrink to the available width instead.
 */
fieldset {
  min-width: 0;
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
  min-height: var(--touch-min);
  padding: 0.5rem;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
  color: var(--color-text);
  font-size: 1rem;
}

/*
 * Responsive form-grid utility (design §7): single column on mobile, two
 * columns from the tablet breakpoint up. Full-width fields (name, long help
 * text) span both columns via the `.form-grid__full` modifier.
 */
.form-grid {
  display: grid;
  /* `minmax(0, 1fr)`, not `1fr`: a plain `1fr` track cannot shrink below its
     widest child, so one wide control would push the whole page sideways. */
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-4);
}

@media (min-width: 768px) {
  .form-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .form-grid__full {
    grid-column: 1 / -1;
  }
}

.btn {
  min-height: var(--touch-min);
  padding: 0.5rem 1rem;
  border: 1px solid var(--color-primary);
  border-radius: var(--radius-md);
  background: var(--color-primary);
  color: var(--color-on-primary);
  cursor: pointer;
  font-size: 0.9rem;
}

.btn:hover {
  background: var(--color-primary-hover);
  border-color: var(--color-primary-hover);
}

.btn-secondary {
  background: var(--color-surface);
  color: var(--color-text);
  border-color: var(--color-border);
}

.btn-secondary:hover {
  background: var(--color-surface-alt);
}

.btn-danger {
  background: var(--color-danger);
  border-color: var(--color-danger);
  color: var(--color-on-primary);
}

.btn-danger:hover {
  filter: brightness(1.1);
}

.error-msg {
  color: var(--color-danger);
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
  border-bottom: 1px solid var(--color-border);
}

th {
  font-weight: 600;
  border-bottom: 2px solid var(--color-text);
}

.actions {
  display: flex;
  flex-wrap: wrap;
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
  border: 1px solid var(--color-border);
  border-radius: 8px;
  padding: 1rem;
  background: var(--color-surface);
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
  color: var(--color-text-muted);
}

.meta-item {
  background: var(--color-surface-alt);
  padding: 0.15rem 0.5rem;
  border-radius: 3px;
}

.meta-muted {
  background: none;
  color: var(--color-text-muted);
}

.card-actions {
  display: flex;
  gap: 0.5rem;
  margin-top: auto;
  padding-top: 0.5rem;
  border-top: 1px solid var(--color-border);
}

.badge {
  font-size: 0.7rem;
  padding: 0.15rem 0.5rem;
  border-radius: 3px;
  background: var(--color-badge-bg);
  color: var(--color-badge-text);
  text-transform: uppercase;
  font-weight: 500;
}

.badge-ok {
  background: var(--color-badge-ok-bg);
  color: var(--color-badge-ok-text);
}

.badge-error {
  background: var(--color-badge-error-bg);
  color: var(--color-badge-error-text);
}

.badge-pending {
  background: var(--color-badge-pending-bg);
  color: var(--color-badge-pending-text);
}
</style>
