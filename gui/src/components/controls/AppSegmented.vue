<script setup lang="ts" generic="T extends string | number">
import { computed, ref } from 'vue';
import type { Component } from 'vue';

export interface SegmentedOption<V extends string | number> {
  value: V;
  label: string;
  icon?: Component;
}

const props = withDefaults(
  defineProps<{
    modelValue: T;
    options: SegmentedOption<T>[];
    disabled?: boolean;
    dataTestid?: string;
    ariaLabel?: string;
  }>(),
  { disabled: false },
);

const emit = defineEmits<{
  'update:modelValue': [value: T];
}>();

const optionRefs = ref<HTMLButtonElement[]>([]);

const selectedIndex = computed(() => props.options.findIndex((o) => o.value === props.modelValue));

function select(value: T): void {
  if (props.disabled) {
    return;
  }
  if (value !== props.modelValue) {
    emit('update:modelValue', value);
  }
}

function focusIndex(index: number): void {
  const el = optionRefs.value[index];
  if (el) {
    el.focus();
  }
}

function moveTo(index: number): void {
  if (props.disabled || props.options.length === 0) {
    return;
  }
  const count = props.options.length;
  const next = ((index % count) + count) % count;
  const option = props.options[next];
  if (option) {
    select(option.value);
    focusIndex(next);
  }
}

function onKeydown(event: KeyboardEvent, index: number): void {
  if (props.disabled) {
    return;
  }
  switch (event.key) {
    case 'ArrowRight':
    case 'ArrowDown':
      event.preventDefault();
      moveTo(index + 1);
      break;
    case 'ArrowLeft':
    case 'ArrowUp':
      event.preventDefault();
      moveTo(index - 1);
      break;
    case 'Home':
      event.preventDefault();
      moveTo(0);
      break;
    case 'End':
      event.preventDefault();
      moveTo(props.options.length - 1);
      break;
    case ' ':
    case 'Enter': {
      event.preventDefault();
      const option = props.options[index];
      if (option) {
        select(option.value);
      }
      break;
    }
    default:
      break;
  }
}

function setOptionRef(el: Element | null, index: number): void {
  if (el instanceof HTMLButtonElement) {
    optionRefs.value[index] = el;
  }
}

function tabIndexFor(index: number): number {
  // Roving tabindex: the selected option is tabbable; if nothing is selected,
  // the first option is tabbable.
  if (selectedIndex.value === -1) {
    return index === 0 ? 0 : -1;
  }
  return index === selectedIndex.value ? 0 : -1;
}
</script>

<template>
  <div
    class="segmented"
    role="radiogroup"
    :aria-label="ariaLabel"
    :aria-disabled="disabled || undefined"
    :data-testid="dataTestid"
  >
    <button
      v-for="(option, index) in options"
      :key="String(option.value)"
      :ref="(el) => setOptionRef(el as Element | null, index)"
      type="button"
      class="segmented__option"
      role="radio"
      :data-value="String(option.value)"
      :aria-checked="option.value === modelValue"
      :aria-label="option.label"
      :tabindex="tabIndexFor(index)"
      :disabled="disabled"
      :class="{ 'segmented__option--active': option.value === modelValue }"
      @click="select(option.value)"
      @keydown="onKeydown($event, index)"
    >
      <component :is="option.icon" v-if="option.icon" :size="18" class="segmented__icon" />
      <span class="segmented__label">{{ option.label }}</span>
    </button>
  </div>
</template>

<style scoped>
.segmented {
  display: inline-flex;
  /* Wrap onto several rows on a narrow screen instead of overflowing it. */
  flex-wrap: wrap;
  max-width: 100%;
  gap: var(--space-1);
  padding: var(--space-1);
  background: var(--color-surface-alt);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.segmented[aria-disabled='true'] {
  opacity: 0.6;
}

.segmented__option {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  min-height: var(--touch-min);
  padding: 0 var(--space-4);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background-color 0.15s ease,
    color 0.15s ease;
}

.segmented__option:hover:not(:disabled):not(.segmented__option--active) {
  color: var(--color-text);
  background: var(--color-surface);
}

.segmented__option--active {
  background: var(--color-primary);
  color: var(--color-on-primary);
}

.segmented__option:disabled {
  cursor: not-allowed;
}

.segmented__option:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.segmented__icon {
  flex-shrink: 0;
}
</style>
