<script setup lang="ts">
/**
 * Layouts_View (Flexible Layouts) — lists all layouts, built-ins first then
 * customs (Req 3.6 order, straight from the API). Built-ins expose a
 * "Duplicate to customize" action that opens the create flow pre-filled from
 * the built-in's base preset + percentages. Customs expose Edit and Delete;
 * Delete is enabled only for layouts referenced by zero dashboards, and the
 * view surfaces the referencing list when the service rejects a delete with a
 * 409 (Req 8.1, 8.3).
 *
 * Requirements: 3.6, 4.1, 4.2, 8.1, 8.3
 */
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import {
  listLayouts,
  getLayoutDashboards,
  deleteLayout,
  ApiError,
  type Layout,
  type LayoutDashboardRef,
} from '../api';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();

const layouts = ref<Layout[]>([]);
const loading = ref(true);
const error = ref('');

/** Per-layout reference count (custom layouts only), keyed by layout id. */
const referenceCounts = ref<Record<number, number>>({});
/** Per-layout referencing-dashboard lists surfaced on a 409 delete, by id. */
const referenceLists = ref<Record<number, LayoutDashboardRef[]>>({});

const builtins = computed(() => layouts.value.filter((l) => l.builtinKey !== null));
const customs = computed(() => layouts.value.filter((l) => l.builtinKey === null));

async function load() {
  loading.value = true;
  error.value = '';
  try {
    layouts.value = await listLayouts();
    // Resolve reference counts for custom layouts so Delete can be gated on
    // zero references (the service still enforces this with a 409).
    const counts: Record<number, number> = {};
    await Promise.all(
      layouts.value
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

function duplicate(layout: Layout) {
  router.push({ name: 'layout-create', query: { from: String(layout.id) } });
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
    <div class="list-header">
      <h1>Layouts</h1>
    </div>

    <div v-if="error" class="error-msg" data-testid="layouts-error">{{ error }}</div>
    <div v-if="loading">Loading layouts...</div>

    <template v-else>
      <!-- Built-ins first (Req 3.6). -->
      <section class="layout-section" data-testid="builtin-section">
        <h2 class="section-heading">Built-in layouts</h2>
        <div class="card-grid">
          <div
            v-for="layout in builtins"
            :key="layout.id"
            class="card"
            :data-testid="`layout-row-${layout.id}`"
          >
            <div class="card-header">
              <span class="card-title">{{ layout.name }}</span>
              <span class="badge" data-testid="builtin-badge">Built-in</span>
            </div>
            <div class="card-meta">
              <span class="meta-item">{{ layout.basePresetKey }}</span>
            </div>
            <div class="card-actions">
              <button
                class="btn btn-secondary btn-sm"
                :data-testid="`layout-duplicate-${layout.id}`"
                @click="duplicate(layout)"
              >
                Duplicate to customize
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- Customs next (Req 3.6). -->
      <section class="layout-section" data-testid="custom-section">
        <h2 class="section-heading">Custom layouts</h2>
        <p v-if="customs.length === 0" class="empty-state">
          No custom layouts yet. Duplicate a built-in to create one.
        </p>
        <div v-else class="card-grid">
          <div
            v-for="layout in customs"
            :key="layout.id"
            class="card"
            :data-testid="`layout-row-${layout.id}`"
          >
            <div class="card-header">
              <span class="card-title">{{ layout.name }}</span>
            </div>
            <div class="card-meta">
              <span class="meta-item">{{ layout.basePresetKey }}</span>
              <span
                v-if="referenceCounts[layout.id] !== undefined"
                class="meta-item"
                :data-testid="`layout-ref-count-${layout.id}`"
              >
                {{ referenceCounts[layout.id] }} dashboard(s)
              </span>
            </div>
            <div class="card-actions">
              <button
                class="btn btn-secondary btn-sm"
                :data-testid="`layout-edit-${layout.id}`"
                @click="edit(layout)"
              >
                Edit
              </button>
              <button
                class="btn btn-danger btn-sm"
                :disabled="!canDelete(layout)"
                :data-testid="`layout-delete-${layout.id}`"
                @click="handleDelete(layout)"
              >
                Delete
              </button>
            </div>
            <!-- Referencing dashboards surfaced on a 409 delete (Req 8.3). -->
            <div
              v-if="referenceLists[layout.id] && referenceLists[layout.id]!.length > 0"
              class="ref-list"
              :data-testid="`layout-references-${layout.id}`"
            >
              <p class="ref-list__title">In use by:</p>
              <ul>
                <li v-for="ref in referenceLists[layout.id]" :key="ref.id">{{ ref.name }}</li>
              </ul>
            </div>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.list-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.layout-section {
  margin-top: var(--space-5);
}

.section-heading {
  font-size: var(--font-lg);
  margin-bottom: var(--space-3);
}

.empty-state {
  color: var(--color-text-muted);
}

.card-actions {
  display: flex;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.btn-sm {
  padding: var(--space-1) var(--space-2);
  font-size: var(--font-xs);
}

.ref-list {
  margin-top: var(--space-3);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.ref-list__title {
  font-weight: 600;
  margin-bottom: var(--space-1);
}
</style>
