<script setup lang="ts">
/**
 * LayoutNew (Flexible Layouts) — the interstitial base-preset chooser shown
 * when the operator starts a new layout. Picking a base preset navigates to the
 * editor (`/layouts/new/:preset`), where its tracks are sized. This keeps the
 * editor focused on sizing (no preset dropdown): the structural choice is made
 * here, up front.
 *
 * Requirements: 3.6, 4.1
 */
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { getLayoutTemplates, type LayoutTemplate } from '../api';

const router = useRouter();

const templates = ref<Record<string, LayoutTemplate>>({});
const loading = ref(true);
const error = ref('');

/** Preset entries in registry order (built-in order == API/registry order). */
const presets = computed<Array<{ key: string; template: LayoutTemplate }>>(() =>
  Object.entries(templates.value).map(([key, template]) => ({ key, template })),
);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    templates.value = await getLayoutTemplates();
  } catch {
    error.value = 'Failed to load layout presets';
  } finally {
    loading.value = false;
  }
}

function choose(key: string) {
  router.push({ name: 'layout-create', params: { preset: key } });
}

/** Grid-cell styles for a mini preview of the preset's slot geometry. */
function previewStyle(template: LayoutTemplate) {
  return {
    gridTemplateColumns: `repeat(${template.columns}, 1fr)`,
    gridTemplateRows: `repeat(${template.rows}, 1fr)`,
  };
}
function slotStyle(slot: LayoutTemplate['slots'][number]) {
  return {
    gridColumn: `${slot.colStart} / ${slot.colEnd}`,
    gridRow: `${slot.rowStart} / ${slot.rowEnd}`,
  };
}

onMounted(load);
</script>

<template>
  <div class="container">
    <div class="page-header">
      <h1>Choose a base preset</h1>
      <div class="actions">
        <button class="btn btn-secondary" @click="router.push('/layouts')">Cancel</button>
      </div>
    </div>

    <p class="intro">
      Pick the grid structure to start from. You’ll size its rows and columns on the next step.
    </p>

    <div v-if="error" class="error-msg" data-testid="layout-new-error">{{ error }}</div>
    <div v-if="loading">Loading presets...</div>

    <div v-else class="preset-grid" data-testid="preset-grid">
      <button
        v-for="preset in presets"
        :key="preset.key"
        type="button"
        class="preset-card"
        :data-testid="`preset-choice-${preset.key}`"
        @click="choose(preset.key)"
      >
        <div class="preset-card__preview" :style="previewStyle(preset.template)">
          <div
            v-for="(slot, i) in preset.template.slots"
            :key="i"
            class="preset-card__slot"
            :style="slotStyle(slot)"
          />
        </div>
        <div class="preset-card__meta">
          <span class="preset-card__name">{{ preset.template.label }}</span>
          <span class="preset-card__dims">
            {{ preset.template.columns }}×{{ preset.template.rows }} ·
            {{ preset.template.slotCount }} slot{{ preset.template.slotCount === 1 ? '' : 's' }}
          </span>
        </div>
      </button>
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

.intro {
  color: var(--color-text-muted);
  margin-bottom: var(--space-4);
}

.preset-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: var(--space-4);
}

.preset-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  cursor: pointer;
  text-align: left;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease,
    transform 0.15s ease;
}

.preset-card:hover {
  border-color: var(--color-primary);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
  transform: translateY(-2px);
}

.preset-card:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.preset-card__preview {
  display: grid;
  gap: 3px;
  width: 100%;
  aspect-ratio: 5 / 3;
  background: var(--color-border);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.preset-card__slot {
  background: var(--color-surface-alt);
}

.preset-card__meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.preset-card__name {
  font-weight: 600;
}

.preset-card__dims {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}
</style>
