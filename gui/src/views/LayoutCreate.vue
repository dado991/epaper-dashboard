<script setup lang="ts">
/**
 * LayoutCreate (Flexible Layouts) — hosts the Divider_Editor for authoring a
 * new custom layout. Supports the "duplicate to customize" flow: when opened
 * with `?from=<layoutId>` the base preset + divider percentages are pre-filled
 * from the source layout (Req 4.1). Otherwise the admin picks a base preset and
 * the editor seeds equal-share percentages for it.
 *
 * Requirements: 3.6, 4.1, 8.1
 */
import { ref, computed, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  createLayout,
  getLayout,
  listLayouts,
  getLayoutTemplates,
  ApiError,
  type DividerPercentages,
  type LayoutTemplate,
} from '../api';
import { AppSelect } from '../components/controls';
import DividerEditor from '../components/DividerEditor.vue';
import { equalShareDividers } from '../components/dividerMath';

const route = useRoute();
const router = useRouter();

const templates = ref<Record<string, LayoutTemplate>>({});
const existingNames = ref<string[]>([]);
const loading = ref(true);
const error = ref('');
const submitting = ref(false);

const name = ref('');
const basePresetKey = ref('single');
const dividers = ref<DividerPercentages>({ columnSizes: [100], rowSizes: [100] });
/** In create mode the editor proposes a default name; a duplicate keeps edit. */
const mode = ref<'create' | 'edit'>('create');

const currentTemplate = computed<LayoutTemplate | undefined>(
  () => templates.value[basePresetKey.value],
);

const baseLabel = computed(() => currentTemplate.value?.label ?? '');

const basePresetOptions = computed<{ value: string; label: string }[]>(() =>
  Object.entries(templates.value).map(([key, tmpl]) => ({
    value: key,
    label: `${tmpl.label} (${tmpl.slotCount} slot${tmpl.slotCount > 1 ? 's' : ''})`,
  })),
);

/** Re-seed equal-share percentages when the base preset changes (create flow). */
function onBasePresetChange(key: string) {
  basePresetKey.value = key;
  const tmpl = templates.value[key];
  if (tmpl) {
    dividers.value = equalShareDividers(tmpl.columns, tmpl.rows);
  }
}

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [tmpls, allLayouts] = await Promise.all([getLayoutTemplates(), listLayouts()]);
    templates.value = tmpls;
    existingNames.value = allLayouts.map((l) => l.name);

    const fromId = route.query.from;
    if (typeof fromId === 'string' && fromId.length > 0) {
      // Duplicate-to-customize: prefill base preset + percentages from source.
      const source = await getLayout(Number(fromId));
      basePresetKey.value = source.basePresetKey;
      dividers.value = {
        columnSizes: [...source.dividerPercentages.columnSizes],
        rowSizes: [...source.dividerPercentages.rowSizes],
      };
      // A duplicate carries its own structure already; still propose a name.
      mode.value = 'create';
    } else {
      // Fresh create: seed equal-share for the default base preset.
      const tmpl = tmpls[basePresetKey.value];
      if (tmpl) {
        dividers.value = equalShareDividers(tmpl.columns, tmpl.rows);
      }
    }
  } catch {
    error.value = 'Failed to load layout templates';
  } finally {
    loading.value = false;
  }
}

async function handleSubmit() {
  error.value = '';
  submitting.value = true;
  try {
    await createLayout({
      name: name.value.trim(),
      basePresetKey: basePresetKey.value,
      dividerPercentages: dividers.value,
    });
    await router.push('/layouts');
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to create layout (${err.status})`;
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
    <h1>Create Layout</h1>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <form @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg" data-testid="layout-create-error">{{ error }}</div>

        <div class="form-group">
          <label for="layout-base-preset">Base preset</label>
          <AppSelect
            :model-value="basePresetKey"
            :options="basePresetOptions"
            data-testid="layout-base-preset"
            @update:model-value="onBasePresetChange(String($event))"
          />
        </div>

        <DividerEditor
          v-if="currentTemplate"
          v-model="dividers"
          v-model:name="name"
          :base-preset-key="basePresetKey"
          :template="currentTemplate"
          :mode="mode"
          :base-label="baseLabel"
          :existing-names="existingNames"
        />

        <div class="actions form-actions">
          <button
            type="submit"
            class="btn"
            :disabled="submitting"
            data-testid="layout-create-submit"
          >
            {{ submitting ? 'Creating...' : 'Create Layout' }}
          </button>
          <button type="button" class="btn btn-secondary" @click="router.push('/layouts')">
            Cancel
          </button>
        </div>
      </form>
    </template>
  </div>
</template>

<style scoped>
.form-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-bottom: var(--space-4);
}

.form-actions {
  margin-top: var(--space-4);
  display: flex;
  gap: var(--space-2);
}
</style>
