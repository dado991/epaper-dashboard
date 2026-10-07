<script setup lang="ts">
/**
 * Layouts_View (Flexible Layouts) — lists all layouts as a table, built-ins
 * first then customs (Req 3.6 order, straight from the API). A "New Layout"
 * action at the top of the page opens the base-preset chooser (interstitial).
 * Built-in rows expose a "Duplicate" action that opens the create flow
 * pre-filled from the built-in's base preset + percentages. Custom rows expose
 * Edit and Delete; Delete is enabled only for layouts referenced by zero
 * dashboards, and the view surfaces the referencing list when the service
 * rejects a delete with a 409 (Req 8.1, 8.3).
 *
 * Requirements: 3.6, 4.1, 4.2, 8.1, 8.3
 */
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import {
  listLayouts,
  getLayoutTemplates,
  getLayoutDashboards,
  deleteLayout,
  ApiError,
  type Layout,
  type LayoutDashboardRef,
  type LayoutTemplate,
} from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();

const layouts = ref<Layout[]>([]);
const templates = ref<Record<string, LayoutTemplate>>({});
const loading = ref(true);
const error = ref('');

/** Per-layout reference count (custom layouts only), keyed by layout id. */
const referenceCounts = ref<Record<number, number>>({});
/** Per-layout referencing-dashboard lists surfaced on a 409 delete, by id. */
const referenceLists = ref<Record<number, LayoutDashboardRef[]>>({});

// Built-ins first, then customs — the API already returns them in that order,
// but we partition explicitly so the table can group + label them.
const builtins = computed(() => layouts.value.filter((l) => l.builtinKey !== null));
const customs = computed(() => layouts.value.filter((l) => l.builtinKey === null));

/** A compact `COLS×ROWS grid` / `N slots` description for a layout's preset. */
function presetSummary(layout: Layout): string {
  const tmpl = templates.value[layout.basePresetKey];
  if (!tmpl) return layout.basePresetKey;
  const slots = `${tmpl.slotCount} slot${tmpl.slotCount === 1 ? '' : 's'}`;
  return `${tmpl.columns}×${tmpl.rows} · ${slots}`;
}

/** The human label for a layout's base preset (falls back to the key). */
function presetLabel(layout: Layout): string {
  return templates.value[layout.basePresetKey]?.label ?? layout.basePresetKey;
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [allLayouts, tmpls] = await Promise.all([listLayouts(), getLayoutTemplates()]);
    layouts.value = allLayouts;
    templates.value = tmpls;
    // Resolve reference counts for custom layouts so Delete can be gated on
    // zero references (the service still enforces this with a 409).
    const counts: Record<number, number> = {};
    await Promise.all(
      allLayouts
        .filter((l) => l.builtinKey === null)
        .map(async (l) => {
          try {
            const refs = await getLayoutDashboards(l.id);
            counts[l.id] = refs.length;
          } catch {
            // Leave undefined → treated as "unknown", Delete stays guarded.
          }
        }),
    );
    referenceCounts.value = counts;
  } catch {
    error.value = 'Failed to load layouts';
  } finally {
    loading.value = false;
  }
}

/** Delete is only enabled when we know the layout has zero references. */
function canDelete(layout: Layout): boolean {
  return referenceCounts.value[layout.id] === 0;
}

function newLayout() {
  router.push('/layouts/new');
}

function duplicate(layout: Layout) {
  // Open the editor directly, pre-filled from this layout (skips the chooser).
  router.push({
    name: 'layout-create',
    params: { preset: layout.basePresetKey },
    query: { from: String(layout.id) },
  });
}

function edit(layout: Layout) {
  router.push(`/layouts/${layout.id}/edit`);
}

async function handleDelete(layout: Layout) {
  const ok = await confirm({
    title: 'Delete Layout',
    message: `Delete layout "${layout.name}"?`,
    confirmLabel: 'Delete',
    variant: 'danger',
  });
  if (!ok) return;
  try {
    await deleteLayout(layout.id);
    delete referenceLists.value[layout.id];
    await load();
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      // Surface the referencing list carried on the 409 body (Req 8.3).
      const body = err.body as { references?: LayoutDashboardRef[] };
      const refs = body?.references ?? [];
      referenceLists.value = { ...referenceLists.value, [layout.id]: refs };
      referenceCounts.value = { ...referenceCounts.value, [layout.id]: refs.length };
    } else {
      error.value = 'Failed to delete layout';
    }
  }
}

onMounted(load);
</script>

<template>
  <div class="container">
    <div class="page-header">
      <h1>Layouts</h1>
      <div class="actions">
        <button class="btn" data-testid="create-layout-btn" @click="newLayout">+ New Layout</button>
      </div>
    </div>

    <div v-if="error" class="error-msg" data-testid="layouts-error">{{ error }}</div>
    <div v-if="loading">Loading layouts...</div>

    <div v-else class="table-wrap">
      <table data-testid="layouts-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Base preset</th>
            <th>Grid</th>
            <th>Used by</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          <!-- Custom layouts first (user-created, most relevant). -->
          <tr v-for="layout in customs" :key="layout.id" :data-testid="`layout-row-${layout.id}`">
            <td>{{ layout.name }}</td>
            <td>
              <span class="badge badge-custom">Custom</span>
            </td>
            <td>{{ presetLabel(layout) }}</td>
            <td class="meta-muted">{{ presetSummary(layout) }}</td>
            <td>
              <template v-if="referenceCounts[layout.id] !== undefined">
                <span :data-testid="`layout-ref-count-${layout.id}`">
                  {{ referenceCounts[layout.id] }} dashboard{{
                    referenceCounts[layout.id] === 1 ? '' : 's'
                  }}
                </span>
                <!-- Referencing dashboards surfaced on a 409 delete (Req 8.3). -->
                <div
                  v-if="referenceLists[layout.id] && referenceLists[layout.id]!.length > 0"
                  class="ref-list"
                  :data-testid="`layout-references-${layout.id}`"
                >
                  <span class="ref-list__title">In use by:</span>
                  {{ referenceLists[layout.id]!.map((r) => r.name).join(', ') }}
                </div>
              </template>
              <span v-else class="meta-muted">—</span>
            </td>
            <td class="actions">
              <button
                class="btn btn-secondary"
                :data-testid="`layout-edit-${layout.id}`"
                @click="edit(layout)"
              >
                Edit
              </button>
              <button
                class="btn btn-danger"
                :disabled="!canDelete(layout)"
                :data-testid="`layout-delete-${layout.id}`"
                @click="handleDelete(layout)"
              >
                Delete
              </button>
            </td>
          </tr>

          <!-- Built-in layouts next. -->
          <tr v-for="layout in builtins" :key="layout.id" :data-testid="`layout-row-${layout.id}`">
            <td>{{ layout.name }}</td>
            <td>
              <span class="badge" data-testid="builtin-badge">Built-in</span>
            </td>
            <td>{{ presetLabel(layout) }}</td>
            <td class="meta-muted">{{ presetSummary(layout) }}</td>
            <td class="meta-muted">—</td>
            <td class="actions">
              <button
                class="btn btn-secondary"
                :data-testid="`layout-duplicate-${layout.id}`"
                @click="duplicate(layout)"
              >
                Duplicate
              </button>
            </td>
          </tr>
        </tbody>
      </table>

      <p v-if="customs.length === 0" class="empty-state" data-testid="custom-empty">
        No custom layouts yet. Use “New Layout” or duplicate a built-in to create one.
      </p>
    </div>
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

.empty-state {
  color: var(--color-text-muted);
  margin-top: var(--space-3);
}

.badge-custom {
  background: var(--color-surface-alt);
  color: var(--color-text-muted);
}

.ref-list {
  margin-top: var(--space-1);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.ref-list__title {
  font-weight: 600;
}
</style>
