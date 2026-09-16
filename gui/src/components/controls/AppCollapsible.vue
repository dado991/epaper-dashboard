<script setup lang="ts">
/**
 * A lightweight collapsible section built on the native <details>/<summary>
 * elements, styled to match the design system. Used to shorten long forms by
 * letting rarely-changed groups (e.g. conversion method, advanced options)
 * collapse. The open state is uncontrolled by default but can be seeded via
 * `defaultOpen`.
 */
import { IconChevron } from '../icons';

withDefaults(
  defineProps<{
    /** Section title shown in the summary row. */
    title: string;
    /**
     * Optional short summary of the current value/state, shown muted next to
     * the title so users see the selection without expanding.
     */
    hint?: string;
    /** When true the section starts expanded. Defaults to collapsed. */
    defaultOpen?: boolean;
    dataTestid?: string;
  }>(),
  { defaultOpen: false },
);
</script>

<template>
  <details class="collapsible" :open="defaultOpen" :data-testid="dataTestid">
    <summary class="collapsible__summary">
      <span class="collapsible__title">{{ title }}</span>
      <span v-if="hint" class="collapsible__hint">{{ hint }}</span>
      <IconChevron :size="18" class="collapsible__chevron" />
    </summary>
    <div class="collapsible__body">
      <slot />
    </div>
  </details>
</template>

<style scoped>
.collapsible {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  margin-top: var(--space-4);
  background: var(--color-surface);
}

.collapsible__summary {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-min);
  padding: var(--space-3) var(--space-4);
  font-weight: 600;
  cursor: pointer;
  list-style: none;
  user-select: none;
}

/* Hide the native disclosure triangle across engines. */
.collapsible__summary::-webkit-details-marker {
  display: none;
}

.collapsible__summary:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
  border-radius: var(--radius-md);
}

.collapsible__title {
  flex-shrink: 0;
}

.collapsible__hint {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-muted);
  font-weight: 400;
  font-size: var(--font-sm);
}

.collapsible__chevron {
  flex-shrink: 0;
  margin-left: auto;
  color: var(--color-text-muted);
  transition: transform 0.15s ease;
}

.collapsible[open] .collapsible__chevron {
  transform: rotate(180deg);
}

.collapsible__body {
  padding: 0 var(--space-4) var(--space-4);
}
</style>
