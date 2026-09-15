<script setup lang="ts">
const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    disabled?: boolean;
    label?: string;
    dataTestid?: string;
  }>(),
  { disabled: false },
);

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

function toggle(): void {
  if (props.disabled) {
    return;
  }
  emit('update:modelValue', !props.modelValue);
}

function onKeydown(event: KeyboardEvent): void {
  if (props.disabled) {
    return;
  }
  if (event.key === ' ' || event.key === 'Enter') {
    event.preventDefault();
    toggle();
  }
}
</script>

<template>
  <button
    type="button"
    class="switch"
    role="switch"
    :aria-checked="modelValue"
    :aria-label="label"
    :disabled="disabled"
    :class="{ 'switch--on': modelValue }"
    :data-testid="dataTestid"
    @click="toggle"
    @keydown="onKeydown"
  >
    <span class="switch__track">
      <span class="switch__thumb" />
    </span>
    <span v-if="label" class="switch__label">{{ label }}</span>
  </button>
</template>

<style scoped>
.switch {
  display: inline-flex;
  align-items: center;
  gap: var(--space-3);
  min-height: var(--touch-min);
  padding: 0 var(--space-2);
  background: transparent;
  border: none;
  color: var(--color-text);
  font-size: var(--font-sm);
  cursor: pointer;
}

.switch:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.switch:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}

.switch__track {
  position: relative;
  flex-shrink: 0;
  width: 40px;
  height: 24px;
  border-radius: 999px;
  background: var(--color-border);
  transition: background-color 0.15s ease;
}

.switch--on .switch__track {
  background: var(--color-primary);
}

.switch__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--color-surface);
  transition: transform 0.15s ease;
}

.switch--on .switch__thumb {
  transform: translateX(16px);
}

.switch__label {
  line-height: 1.2;
}
</style>
