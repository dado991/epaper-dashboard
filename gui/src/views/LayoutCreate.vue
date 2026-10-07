<script setup lang="ts">
/**
 * LayoutCreate (Flexible Layouts) — the layout editor. The base preset is
 * chosen up front on the interstitial chooser (`/layouts/new`) and arrives as
 * the `:preset` route param, so there is no preset dropdown here — the editor
 * is focused purely on naming + sizing. Supports the "duplicate to customize"
 * flow: when opened with `?from=<layoutId>` the divider percentages are
 * pre-filled from the source layout (Req 4.1).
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
import DividerEditor from '../components/DividerEditor.vue';
import { equalShareDividers, proposeDefaultName } from '../components/dividerMath';

const route = useRoute();
const router = useRouter();

/** The base preset chosen on the interstitial chooser (route param). */
const basePresetKey = computed(() => String(route.params.preset ?? ''));

const templates = ref<Record<string, LayoutTemplate>>({});
const existingNames = ref<string[]>([]);
const loading = ref(true);
const error = ref('');
const submitting = ref(false);

const name = ref('');
const dividers = ref<DividerPercentages>({ columnSizes: [100], rowSizes: [100] });

const currentTemplate = computed<LayoutTemplate | undefined>(
  () => templates.value[basePresetKey.value],
);

const baseLabel = computed(() => currentTemplate.value?.label ?? '');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [tmpls, allLayouts] = await Promise.all([getLayoutTemplates(), listLayouts()]);
    templates.value = tmpls;
    existingNames.value = allLayouts.map((l) => l.name);

    const tmpl = tmpls[basePresetKey.value];
    if (!tmpl) {
      // An unknown/absent preset param means the chooser was bypassed with a
      // bad value — send the operator back to pick a valid base preset.
      error.value = 'Unknown base preset. Please choose a layout to start from.';
      return;
    }

    const fromId = route.query.from;
    if (typeof fromId === 'string' && fromId.length > 0) {
      // Duplicate-to-customize: prefill percentages from the source layout.
      const source = await getLayout(Number(fromId));
      dividers.value = {
        columnSizes: [...source.dividerPercentages.columnSizes],
        rowSizes: [...source.dividerPercentages.rowSizes],
      };
    } else {
      // Fresh create: seed equal-share tracks for the chosen base preset.
      dividers.value = equalShareDividers(tmpl.columns, tmpl.rows);
    }

    // Propose an editable default name (the editor used to do this; now the
    // name field lives on the page, so seed it here when empty).
    if (name.value.trim() === '') {
      name.value = proposeDefaultName(tmpl.label, existingNames.value);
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
    <div class="page-header">
      <h1>Create Layout</h1>
      <span v-if="currentTemplate" class="preset-chip" data-testid="layout-base-preset-label">
        {{ baseLabel }}
      </span>
    </div>

    <div v-if="loading">Loading...</div>

    <template v-else>
      <form @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg" data-testid="layout-create-error">{{ error }}</div>

        <div class="form-group">
          <label for="layout-name">Name</label>
          <input
            id="layout-name"
            v-model="name"
            type="text"
            autocomplete="off"
            data-testid="layout-name"
            placeholder="Layout name"
          />
        </div>

        <DividerEditor
          v-if="currentTemplate"
          v-model="dividers"
          :base-preset-key="basePresetKey"
          :template="currentTemplate"
        />

        <div class="actions form-actions">
          <button
            type="submit"
            class="btn"
            :disabled="submitting || !currentTemplate"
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
.page-header {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  flex-wrap: wrap;
}

/* The global h1 carries a 1.5rem bottom margin; keep it as the header's own
   spacing but neutralize it for baseline alignment with the chip. */
.page-header h1 {
  margin-bottom: 0;
}

.page-header {
  margin-bottom: var(--space-5);
}

.preset-chip {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  background: var(--color-surface-alt);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  padding: var(--space-1) var(--space-2);
  line-height: 1.4;
}

.form-actions {
  margin-top: var(--space-4);
  display: flex;
  gap: var(--space-2);
}
</style>
