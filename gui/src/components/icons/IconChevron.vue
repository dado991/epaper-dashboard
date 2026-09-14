<script setup lang="ts">
import { computed } from 'vue';

type Direction = 'up' | 'down' | 'left' | 'right';

const props = withDefaults(defineProps<{ size?: number | string; direction?: Direction }>(), {
  size: 20,
  direction: 'down',
});

const rotation = computed<number>(() => {
  switch (props.direction) {
    case 'up':
      return 180;
    case 'left':
      return 90;
    case 'right':
      return -90;
    case 'down':
    default:
      return 0;
  }
});
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
    :style="{ transform: `rotate(${rotation}deg)` }"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
</template>
