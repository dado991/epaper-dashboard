<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    modelValue: number;
    min: number;
    max: number;
    step?: number;
    disabled?: boolean;
    dataTestid?: string;
    /** Accessible label for both the range and number inputs. */
    ariaLabel?: string;
  }>(),
  { step: 1, disabled: false, dataTestid: undefined, ariaLabel: undefined },
);

const emit = defineEmits<{
  'update:modelValue': [value: number];
}>();

// Clamp to [min, max] so the range slider and the free-typed number input can
// never emit an out-of-bounds value. NaN (e.g. an emptied number field) falls
// back to the current model value.
function clamp(value: number): number {
  if (!Number.isFinite(value)) {
    return props.modelValue;
  }
  return Math.min(props.max, Math.max(props.min, value));
}

function commit(raw: string) {
  const next = clamp(Number(raw));
  if (next !== props.modelValue) {
    emit('update:modelValue', next);
  }
}

// The range input is always in sync because it is bound to the same clamped
// model value the number input commits.
const displayValue = computed(() => props.modelValue);
</script>

<template>
  <div class="slider" :class="{ 'slider--disabled': disabled }" :data-testid="dataTestid">
    <input
      class="slider__range"
      type="range"
      :min="min"
      :max="max"
      :step="step"
      :value="displayValue"
      :disabled="disabled"
      :aria-label="ariaLabel"
      data-testid="slider-range"
      @input="commit(($event.target as HTMLInputElement).value)"
    />
    <input
      class="slider__number"
      type="number"
      :min="min"
      :max="max"
      :step="step"
      :value="displayValue"
      :disabled="disabled"
      :aria-label="ariaLabel"
      data-testid="slider-number"
      @change="commit(($event.target as HTMLInputElement).value)"
    />
  </div>
</template>

<style scoped>
.slider {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.slider__range {
  flex: 1 1 auto;
  min-width: 0;
  height: var(--touch-min);
  accent-color: var(--color-primary);
  cursor: pointer;
}

.slider__range:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

.slider__number {
  flex: 0 0 auto;
  width: 5rem;
  min-height: var(--touch-min);
  padding: 0 var(--space-2);
  font: inherit;
  font-size: var(--font-sm);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.slider__number:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 1px;
  border-color: var(--color-primary);
}

.slider--disabled {
  opacity: 0.6;
}

.slider--disabled .slider__range,
.slider--disabled .slider__number {
  cursor: not-allowed;
}
</style>
