<script setup lang="ts">
import { onBeforeUnmount, ref, useId, watch } from 'vue';
import { IconInfo } from '../icons';

/**
 * A small circled-"i" info affordance that reveals a short hint. It supports
 * every input modality:
 *   - Mouse:    hover to show, leave to hide.
 *   - Keyboard: focus to show, blur to hide, Escape to dismiss.
 *   - Touch:    TAP to toggle, tap outside (or Escape) to dismiss.
 *
 * The hint is wired to the trigger via `aria-describedby` so assistive tech
 * announces it, and the trigger carries an accessible name via `aria-label`
 * (`label` prop).
 *
 * Reusable across menus/forms: pass the hint text via the `text` prop, or
 * supply richer markup through the default slot (slot wins when both exist).
 */
const props = withDefaults(
  defineProps<{
    /** Hint text. Ignored when the default slot is used. */
    text?: string;
    /** Accessible name for the trigger button. */
    label?: string;
    dataTestid?: string;
  }>(),
  { text: '', label: 'More information' },
);

const open = ref(false);
const bubbleId = useId();
const root = ref<HTMLElement | null>(null);

// Track whether the last open was triggered by a tap/click (vs hover), so a
// mouseleave fired by a touch-synthesized event doesn't immediately close a
// tapped-open hint on hybrid devices.
const pinnedOpen = ref(false);

function show(): void {
  open.value = true;
}

function hide(): void {
  open.value = false;
  pinnedOpen.value = false;
}

function onPointerEnter(): void {
  show();
}

function onPointerLeave(): void {
  // Hover-out only closes a hover-opened hint; a tapped/pinned hint stays until
  // an explicit outside tap, Escape, or blur.
  if (!pinnedOpen.value) {
    hide();
  }
}

function toggle(): void {
  if (open.value) {
    hide();
  } else {
    show();
    pinnedOpen.value = true;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) {
    event.preventDefault();
    event.stopPropagation();
    hide();
  } else if (event.key === 'Enter' || event.key === ' ') {
    // Activate like a button (keyboard parity with the tap toggle).
    event.preventDefault();
    toggle();
  }
}

function onFocus(): void {
  show();
}

function onBlur(): void {
  hide();
}

// Dismiss a pinned (tapped) hint when the next pointer interaction lands
// outside this component. Registered only while open to avoid a global
// always-on listener.
function onDocumentPointerDown(event: Event): void {
  const target = event.target as Node | null;
  if (root.value && target && !root.value.contains(target)) {
    hide();
  }
}

watch(open, (isOpen) => {
  if (isOpen) {
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
  } else {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true);
});
</script>

<template>
  <span ref="root" class="info-tooltip" @mouseenter="onPointerEnter" @mouseleave="onPointerLeave">
    <button
      type="button"
      class="info-tooltip__trigger"
      :aria-label="label"
      :aria-describedby="open ? bubbleId : undefined"
      :aria-expanded="open"
      :data-testid="dataTestid"
      @click.stop.prevent="toggle"
      @focus="onFocus"
      @blur="onBlur"
      @keydown="onKeydown"
    >
      <IconInfo :size="18" />
    </button>
    <span v-if="open" :id="bubbleId" role="tooltip" class="info-tooltip__bubble">
      <slot>{{ text }}</slot>
    </span>
  </span>
</template>

<style scoped>
.info-tooltip {
  position: relative;
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
  /* Keep the icon's visual footprint ~18px tall so it doesn't inflate the
     surrounding label line, while the trigger below still exposes a ~44px tap
     target that overflows this box harmlessly. */
  width: 18px;
  height: 18px;
}

.info-tooltip__trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* A full-size tap target for touch (same floor as the other controls),
     centered on the 18px icon via negative offsets so it does not push layout. */
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  min-width: var(--touch-min);
  min-height: var(--touch-min);
  padding: 0;
  background: transparent;
  border: none;
  border-radius: 50%;
  color: var(--color-text-muted);
  cursor: help;
  line-height: 0;
  /* Avoid the iOS tap-highlight flash and double-tap zoom on the trigger. */
  -webkit-tap-highlight-color: transparent;
  touch-action: manipulation;
  transition: color 0.15s ease;
}

.info-tooltip__trigger:hover,
.info-tooltip__trigger:focus-visible,
.info-tooltip__trigger[aria-expanded='true'] {
  color: var(--color-primary);
}

.info-tooltip__trigger:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}

.info-tooltip__bubble {
  position: absolute;
  bottom: calc(100% + var(--space-2));
  /* Anchor to the trigger's left edge and clamp to the viewport so the bubble
     never clips off-screen on narrow/mobile layouts. */
  left: 0;
  z-index: 20;
  width: max-content;
  max-width: min(260px, calc(100vw - 2 * var(--space-4)));
  padding: var(--space-2) var(--space-3);
  background: var(--color-surface);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-md, 0 4px 12px rgb(0 0 0 / 0.15));
  font-size: var(--font-sm);
  font-weight: 400;
  line-height: 1.4;
  white-space: normal;
  text-align: left;
}
</style>
