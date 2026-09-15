<script setup lang="ts" generic="T extends string | number">
import { computed, nextTick, ref, watch } from 'vue';
import IconSearch from '../icons/IconSearch.vue';
import IconCheck from '../icons/IconCheck.vue';

interface Option {
  value: T;
  label: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: T | null;
    options: Option[];
    placeholder?: string;
    disabled?: boolean;
    dataTestid?: string;
  }>(),
  {
    placeholder: '',
    disabled: false,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: T];
}>();

let idCounter = 0;
const uid = `combobox-${(idCounter += 1)}-${Math.random().toString(36).slice(2, 8)}`;
const listboxId = `${uid}-listbox`;

const open = ref(false);
const query = ref('');
const activeIndex = ref(-1);
const inputEl = ref<HTMLInputElement | null>(null);
const listEl = ref<HTMLUListElement | null>(null);

const selectedOption = computed<Option | undefined>(() =>
  props.options.find((option) => option.value === props.modelValue),
);

// Case-insensitive substring match; input order is preserved because we filter
// the props.options array in place (Property 3).
const filteredOptions = computed<Option[]>(() => {
  const q = query.value.trim().toLowerCase();
  if (q === '') {
    return props.options;
  }
  return props.options.filter((option) => option.label.toLowerCase().includes(q));
});

const hasMatches = computed<boolean>(() => filteredOptions.value.length > 0);

const activeDescendantId = computed<string | undefined>(() => {
  if (!open.value || activeIndex.value < 0 || !hasMatches.value) {
    return undefined;
  }
  return optionId(activeIndex.value);
});

function optionId(index: number): string {
  return `${uid}-option-${index}`;
}

function displayValue(): string {
  return selectedOption.value?.label ?? '';
}

function openList(): void {
  if (props.disabled || open.value) {
    return;
  }
  open.value = true;
  query.value = '';
  // Position the active option on the current selection if visible.
  const selectedIndex = filteredOptions.value.findIndex(
    (option) => option.value === props.modelValue,
  );
  activeIndex.value = selectedIndex >= 0 ? selectedIndex : hasMatches.value ? 0 : -1;
}

function closeList(): void {
  if (!open.value) {
    return;
  }
  open.value = false;
  query.value = '';
  activeIndex.value = -1;
}

function selectIndex(index: number): void {
  const option = filteredOptions.value[index];
  if (!option) {
    return;
  }
  emit('update:modelValue', option.value);
  closeList();
}

function moveActive(delta: number): void {
  if (!hasMatches.value) {
    activeIndex.value = -1;
    return;
  }
  const count = filteredOptions.value.length;
  const next = activeIndex.value < 0 ? (delta > 0 ? 0 : count - 1) : activeIndex.value + delta;
  activeIndex.value = ((next % count) + count) % count;
  scrollActiveIntoView();
}

function scrollActiveIntoView(): void {
  void nextTick(() => {
    const list = listEl.value;
    if (!list || activeIndex.value < 0) {
      return;
    }
    const el = list.querySelector<HTMLElement>(`#${CSS.escape(optionId(activeIndex.value))}`);
    el?.scrollIntoView({ block: 'nearest' });
  });
}

function onInput(event: Event): void {
  query.value = (event.target as HTMLInputElement).value;
  if (!open.value) {
    open.value = true;
  }
  // Reset the active option to the first match after every keystroke.
  activeIndex.value = hasMatches.value ? 0 : -1;
}

function onKeydown(event: KeyboardEvent): void {
  if (props.disabled) {
    return;
  }
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault();
      if (!open.value) {
        openList();
      } else {
        moveActive(1);
      }
      break;
    case 'ArrowUp':
      event.preventDefault();
      if (!open.value) {
        openList();
      } else {
        moveActive(-1);
      }
      break;
    case 'Enter':
      if (open.value && activeIndex.value >= 0) {
        event.preventDefault();
        selectIndex(activeIndex.value);
      }
      break;
    case 'Escape':
      if (open.value) {
        event.preventDefault();
        closeList();
      }
      break;
    default:
      break;
  }
}

function onFocus(): void {
  openList();
}

function onBlur(): void {
  // Delay so a mousedown on an option can complete before closing.
  window.setTimeout(() => {
    closeList();
  }, 120);
}

function onOptionMousedown(event: MouseEvent, index: number): void {
  // Prevent the input from losing focus before we handle the selection.
  event.preventDefault();
  selectIndex(index);
}

// Keep the query cleared whenever the list is closed externally.
watch(open, (isOpen) => {
  if (!isOpen) {
    query.value = '';
  }
});

const inputValue = computed<string>(() => (open.value ? query.value : displayValue()));
</script>

<template>
  <div class="app-combobox" :class="{ 'is-disabled': disabled, 'is-open': open }">
    <span class="app-combobox__search-icon" aria-hidden="true">
      <IconSearch :size="18" />
    </span>
    <input
      ref="inputEl"
      class="app-combobox__input"
      type="text"
      role="combobox"
      autocomplete="off"
      :aria-expanded="open"
      aria-haspopup="listbox"
      :aria-controls="listboxId"
      :aria-activedescendant="activeDescendantId"
      :placeholder="placeholder"
      :disabled="disabled"
      :value="inputValue"
      :data-testid="dataTestid"
      @input="onInput"
      @keydown="onKeydown"
      @focus="onFocus"
      @blur="onBlur"
    />
    <ul v-show="open" :id="listboxId" ref="listEl" class="app-combobox__list" role="listbox">
      <template v-if="hasMatches">
        <li
          v-for="(option, index) in filteredOptions"
          :id="optionId(index)"
          :key="String(option.value)"
          class="app-combobox__option"
          :class="{ 'is-active': index === activeIndex }"
          role="option"
          :aria-selected="option.value === modelValue"
          @mousedown="onOptionMousedown($event, index)"
          @mousemove="activeIndex = index"
        >
          <span class="app-combobox__option-label">{{ option.label }}</span>
          <span v-if="option.value === modelValue" class="app-combobox__option-check">
            <IconCheck :size="16" />
          </span>
        </li>
      </template>
      <li
        v-else
        class="app-combobox__empty"
        role="option"
        aria-disabled="true"
        aria-selected="false"
      >
        No matches
      </li>
    </ul>
  </div>
</template>

<style scoped>
.app-combobox {
  position: relative;
  width: 100%;
}

.app-combobox__search-icon {
  position: absolute;
  top: 50%;
  left: var(--space-3);
  display: inline-flex;
  color: var(--color-text-muted);
  pointer-events: none;
  transform: translateY(-50%);
}

.app-combobox__input {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2) var(--space-3) var(--space-2) calc(var(--space-6) + var(--space-1));
  font-size: var(--font-md);
  color: var(--color-text);
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.app-combobox__input:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.app-combobox__input:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}

.app-combobox__list {
  position: absolute;
  z-index: 20;
  top: calc(100% + var(--space-1));
  left: 0;
  width: 100%;
  max-height: 15rem;
  margin: 0;
  padding: var(--space-1);
  overflow-y: auto;
  list-style: none;
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: 0 6px 16px rgb(0 0 0 / 12%);
}

.app-combobox__option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-height: var(--touch-min);
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-md);
  color: var(--color-text);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.app-combobox__option.is-active {
  background-color: var(--color-surface-alt);
}

.app-combobox__option[aria-selected='true'] {
  color: var(--color-primary);
}

.app-combobox__option-check {
  display: inline-flex;
  color: var(--color-primary);
}

.app-combobox__empty {
  min-height: var(--touch-min);
  display: flex;
  align-items: center;
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  cursor: default;
}
</style>
