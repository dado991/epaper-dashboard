<script setup lang="ts" generic="T extends string | number">
import { computed, ref } from 'vue';
import { IconCheck } from '../icons';

export interface RadioOption<V extends string | number> {
  value: V;
  label: string;
  description?: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: T;
    options: RadioOption<T>[];
    disabled?: boolean;
    dataTestid?: string;
    /** Accessible label for the radiogroup as a whole. */
    ariaLabel?: string;
    /**
     * When true, the cards lay out in a responsive grid that flows into
     * multiple columns as horizontal space allows and collapses to a single
     * stacked column on narrow viewports. Defaults to false, which keeps the
     * original single stacked column layout so existing consumers are
     * unaffected.
     */
    columns?: boolean;
  }>(),
  { disabled: false, dataTestid: undefined, ariaLabel: undefined, columns: false },
);

const emit = defineEmits<{
  'update:modelValue': [value: T];
}>();

const selectedIndex = computed(() => props.options.findIndex((o) => o.value === props.modelValue));

// Refs to each radio card so we can move focus when navigating with arrows.
const cardRefs = ref<HTMLButtonElement[]>([]);

function setCardRef(el: Element | null, index: number) {
  if (el) {
    cardRefs.value[index] = el as HTMLButtonElement;
  }
}

function select(index: number) {
  if (props.disabled) {
    return;
  }
  const option = props.options[index];
  if (!option) {
    return;
  }
  if (option.value !== props.modelValue) {
    emit('update:modelValue', option.value);
  }
}

// Arrow keys move selection (and focus) to the next/previous option, wrapping
// at the ends. Home/End jump to the first/last. Space/Enter selects the
// currently focused option. Matches the WAI-ARIA radiogroup pattern.
function onKeydown(event: KeyboardEvent, index: number) {
  if (props.disabled || props.options.length === 0) {
    return;
  }
  const last = props.options.length - 1;
  let next: number | null = null;

  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowRight':
      next = index >= last ? 0 : index + 1;
      break;
    case 'ArrowUp':
    case 'ArrowLeft':
      next = index <= 0 ? last : index - 1;
      break;
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = last;
      break;
    case ' ':
    case 'Enter':
      event.preventDefault();
      select(index);
      return;
    default:
      return;
  }

  event.preventDefault();
  if (next !== null) {
    select(next);
    cardRefs.value[next]?.focus();
  }
}

// Roving tabindex: only the selected option (or the first, when nothing is
// selected yet) is in the tab order; the rest are reached with arrow keys.
function tabIndexFor(index: number): number {
  if (props.disabled) {
    return -1;
  }
  const active = selectedIndex.value === -1 ? 0 : selectedIndex.value;
  return index === active ? 0 : -1;
}
</script>

<template>
  <div
    class="radio-group"
    :class="{ 'radio-group--columns': columns }"
    role="radiogroup"
    :aria-label="ariaLabel"
    :aria-disabled="disabled || undefined"
    :data-testid="dataTestid"
  >
    <button
      v-for="(option, index) in options"
      :key="String(option.value)"
      :ref="(el) => setCardRef(el as Element | null, index)"
      type="button"
      class="radio-card"
      role="radio"
      :aria-checked="option.value === modelValue"
      :tabindex="tabIndexFor(index)"
      :disabled="disabled"
      :data-testid="`radio-option-${option.value}`"
      @click="select(index)"
      @keydown="onKeydown($event, index)"
    >
      <span class="radio-indicator" aria-hidden="true">
        <IconCheck v-if="option.value === modelValue" :size="14" />
      </span>
      <span class="radio-body">
        <span class="radio-label">{{ option.label }}</span>
        <span v-if="option.description" class="radio-description">{{ option.description }}</span>
      </span>
    </button>
  </div>
</template>

<style scoped>
.radio-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.radio-group--columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(var(--radio-col-min, 280px), 1fr));
  align-items: stretch;
  gap: var(--space-2);
}

.radio-card {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-3);
  text-align: left;
  background: var(--color-surface);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font: inherit;
  font-size: var(--font-sm);
  cursor: pointer;
  transition:
    border-color 0.12s ease,
    background 0.12s ease;
}

.radio-card:hover:not(:disabled) {
  border-color: var(--color-primary-hover);
}

.radio-card[aria-checked='true'] {
  border-color: var(--color-primary);
  background: var(--color-surface-alt);
}

.radio-card:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.radio-card:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.radio-indicator {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  margin-top: 1px;
  border: 2px solid var(--color-border);
  border-radius: 50%;
  color: var(--color-on-primary);
  background: var(--color-surface);
}

.radio-card[aria-checked='true'] .radio-indicator {
  border-color: var(--color-primary);
  background: var(--color-primary);
}

.radio-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.radio-label {
  font-weight: 600;
  color: var(--color-text);
}

.radio-description {
  font-size: var(--font-xs);
  color: var(--color-text-muted);
  line-height: 1.4;
}
</style>
