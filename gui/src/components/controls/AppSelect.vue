<script setup lang="ts" generic="T extends string | number">
import { computed } from 'vue';
import IconChevron from '../icons/IconChevron.vue';

interface Option {
  value: T;
  label: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: T;
    options: Option[];
    disabled?: boolean;
    dataTestid?: string;
  }>(),
  {
    disabled: false,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: T];
}>();

// Native <select> values are always strings, so map the raw string back to the
// typed option value to preserve the value type/enum contract (number stays a
// number, string stays a string).
function onChange(event: Event): void {
  const raw = (event.target as HTMLSelectElement).value;
  const match = props.options.find((option) => String(option.value) === raw);
  if (match) {
    emit('update:modelValue', match.value);
  }
}

const selectedRaw = computed<string>(() => String(props.modelValue));
</script>

<template>
  <div class="app-select" :class="{ 'is-disabled': disabled }">
    <select
      class="app-select__native"
      :value="selectedRaw"
      :disabled="disabled"
      :data-testid="dataTestid"
      @change="onChange"
    >
      <option v-for="option in options" :key="String(option.value)" :value="String(option.value)">
        {{ option.label }}
      </option>
    </select>
    <span class="app-select__chevron" aria-hidden="true">
      <IconChevron :size="18" direction="down" />
    </span>
  </div>
</template>

<style scoped>
.app-select {
  position: relative;
  display: inline-flex;
  width: 100%;
}

.app-select__native {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2) calc(var(--space-6) + var(--space-1)) var(--space-2) var(--space-3);
  font-size: var(--font-md);
  color: var(--color-text);
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  appearance: none;
  cursor: pointer;
}

.app-select__native:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.app-select__native:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.app-select__chevron {
  position: absolute;
  top: 50%;
  right: var(--space-3);
  display: inline-flex;
  color: var(--color-text-muted);
  pointer-events: none;
  transform: translateY(-50%);
}
</style>
