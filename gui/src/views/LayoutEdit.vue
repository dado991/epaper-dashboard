<script setup lang="ts">
/**
 * LayoutEdit (Flexible Layouts) — edits a custom layout's name + divider
 * percentages. On open it fetches the layout and its referencing dashboards
 * (`getLayoutDashboards`). When the layout is referenced it shows an
 * In_Use_Warning bar above the Divider_Editor: collapsed by default with the
 * reference count and an expand control, expanding to list each referencing
 * dashboard name in API order (Req 7.1–7.3). Zero references → no warning
 * (Req 7.4). If the references fetch fails, an explicit error is shown and no
 * empty/"unreferenced" warning is rendered (Req 7.6).
 *
 * Requirements: 4.2, 7.1, 7.2, 7.3, 7.4, 7.6, 8.1
 */
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  getLayout,
  getLayoutDashboards,
  getLayoutTemplates,
  updateLayout,
  listLayouts,
  ApiError,
  type DividerPercentages,
  type Layout,
  type LayoutDashboardRef,
  type LayoutTemplate,
} from '../api';
import DividerEditor from '../components/DividerEditor.vue';

const route = useRoute();
const router = useRouter();
const layoutId = computed(() => Number(route.params.id));

const layout = ref<Layout | null>(null);
const templates = ref<Record<string, LayoutTemplate>>({});
const existingNames = ref<string[]>([]);
const loading = ref(true);
const error = ref('');
const submitting = ref(false);
const saved = ref(false);

const name = ref('');
const dividers = ref<DividerPercentages>({ columnSizes: [100], rowSizes: [100] });

// --- In_Use_Warning state (Req 7.1–7.6) -----------------------------------
/** Referencing dashboards in API order; null until resolved. */
const references = ref<LayoutDashboardRef[] | null>(null);
/** True when `getLayoutDashboards` failed — show an explicit error, never an
 * empty "unreferenced" warning (Req 7.6). */
const referencesError = ref(false);
/** The In_Use_Warning expand/collapse state (collapsed by default, Req 7.2). */
const referencesExpanded = ref(false);

const referenceCount = computed(() => references.value?.length ?? 0);
/** Only show the warning when we positively know count > 0 (Req 7.1, 7.4). */
const showInUseWarning = computed(
  () => !referencesError.value && references.value !== null && referenceCount.value > 0,
);

const currentTemplate = computed<LayoutTemplate | undefined>(() =>
  layout.value ? templates.value[layout.value.basePresetKey] : undefined,
);

const baseLabel = computed(() => currentTemplate.value?.label ?? '');

async function load() {
  loading.value = true;
  error.value = '';
  referencesError.value = false;
  try {
    const [loaded, tmpls, allLayouts] = await Promise.all([
      getLayout(layoutId.value),
      getLayoutTemplates(),
      listLayouts(),
    ]);
    layout.value = loaded;
    templates.value = tmpls;
    name.value = loaded.name;
    dividers.value = {
      columnSizes: [...loaded.dividerPercentages.columnSizes],
      rowSizes: [...loaded.dividerPercentages.rowSizes],
    };
    // Existing names excluding this layout's own, so a rename collision check
    // stays meaningful if the editor proposes names (edit mode leaves it be).
    existingNames.value = allLayouts.filter((l) => l.id !== loaded.id).map((l) => l.name);

    // Fetch referencing dashboards separately so a references failure surfaces
    // as its own explicit error, never an empty warning (Req 7.6).
    try {
      references.value = await getLayoutDashboards(layoutId.value);
    } catch {
      references.value = null;
      referencesError.value = true;
    }
  } catch {
    error.value = 'Failed to load layout';
  } finally {
    loading.value = false;
  }
}

async function handleSubmit() {
  error.value = '';
  saved.value = false;
  submitting.value = true;
  try {
    await updateLayout(layoutId.value, {
      name: name.value.trim(),
      dividerPercentages: dividers.value,
    });
    saved.value = true;
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to update layout (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="container">
    <h1>Edit Layout</h1>

    <div v-if="loading">Loading...</div>

    <template v-else-if="layout">
      <!-- In_Use_Warning: only when positively referenced (Req 7.1, 7.4). -->
      <div
        v-if="showInUseWarning"
        class="in-use-warning"
        data-testid="in-use-warning"
        role="status"
      >
        <div class="in-use-warning__head">
          <span data-testid="in-use-count">
            In use by {{ referenceCount }} dashboard{{ referenceCount === 1 ? '' : 's' }}
          </span>
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            :aria-expanded="referencesExpanded"
            data-testid="in-use-expand"
            @click="referencesExpanded = !referencesExpanded"
          >
            {{ referencesExpanded ? 'Hide' : 'Show' }}
          </button>
        </div>
        <ul v-if="referencesExpanded" class="in-use-warning__list" data-testid="in-use-list">
          <li v-for="ref in references" :key="ref.id">{{ ref.name }}</li>
        </ul>
      </div>

      <!-- References fetch failed: explicit error, not an empty warning (7.6). -->
      <div v-else-if="referencesError" class="error-msg" data-testid="in-use-error" role="alert">
        Couldn't load referencing dashboards.
      </div>

      <form @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg" data-testid="layout-edit-error">{{ error }}</div>

        <DividerEditor
          v-if="currentTemplate"
          v-model="dividers"
          v-model:name="name"
          :base-preset-key="layout.basePresetKey"
          :template="currentTemplate"
          mode="edit"
          :base-label="baseLabel"
          :existing-names="existingNames"
        />

        <div class="actions form-actions">
          <button type="submit" class="btn" :disabled="submitting" data-testid="layout-edit-save">
            {{ submitting ? 'Saving...' : 'Save Layout' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/layouts')">
            Cancel
          </button>
          <span v-if="saved" class="success-msg" data-testid="layout-saved">Layout saved.</span>
        </div>
      </form>
    </template>

    <div v-else class="error-msg">{{ error || 'Layout not found' }}</div>
  </div>
</template>

<style scoped>
.in-use-warning {
  border: 1px solid var(--color-warning, #d08700);
  background: var(--color-badge-warn-bg, #fff6e0);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  margin-bottom: var(--space-4);
}

.in-use-warning__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.in-use-warning__list {
  margin: var(--space-2) 0 0;
  padding-left: var(--space-4);
}

.btn-sm {
  padding: var(--space-1) var(--space-2);
  font-size: var(--font-xs);
}

.form-actions {
  margin-top: var(--space-4);
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.success-msg {
  display: inline-block;
  color: var(--color-badge-ok-text);
  background: var(--color-badge-ok-bg);
  border: 1px solid var(--color-success);
  border-radius: var(--radius-sm);
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-sm);
}
</style>
