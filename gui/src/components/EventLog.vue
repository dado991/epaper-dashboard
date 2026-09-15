<script setup lang="ts">
import type { TraceEvent } from '../api';
import { formatEventLine } from '../composables/useEventLog';

const props = withDefaults(
  defineProps<{
    events: TraceEvent[];
    loading?: boolean;
    emptyText?: string;
    showRefresh?: boolean;
    title?: string;
    subtitle?: string;
  }>(),
  {
    loading: false,
    emptyText: 'No events.',
    showRefresh: false,
    title: undefined,
    subtitle: undefined,
  },
);

defineEmits<{
  (e: 'refresh'): void;
}>();
</script>

<template>
  <div
    v-if="props.showRefresh"
    class="event-log-header"
    :class="{ 'event-log-header-no-title': !props.title && !props.subtitle }"
  >
    <div v-if="props.title || props.subtitle" class="event-log-header-text">
      <span v-if="props.title" class="event-log-title">{{ props.title }}</span>
      <span v-if="props.subtitle" class="event-log-subtitle">{{ props.subtitle }}</span>
    </div>
    <button
      type="button"
      class="btn btn-secondary event-log-refresh"
      data-testid="event-log-refresh"
      :disabled="props.loading"
      :aria-label="props.loading ? 'Refreshing' : 'Refresh'"
      title="Refresh"
      @click="$emit('refresh')"
    >
      <span class="event-log-refresh-icon" :class="{ spinning: props.loading }" aria-hidden="true"
        >↻</span
      >
    </button>
  </div>
  <div class="event-log" data-testid="event-log">
    <div v-if="loading" class="event-log-status" data-testid="event-log-loading">Loading…</div>
    <div
      v-else-if="props.events.length === 0"
      class="event-log-status event-log-empty"
      data-testid="event-log-empty"
    >
      {{ props.emptyText }}
    </div>
    <template v-else>
      <div v-for="event in props.events" :key="event.id" class="event-log-line">
        {{ formatEventLine(event) }}
      </div>
    </template>
  </div>
</template>

<style scoped>
.event-log-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.5rem;
}

.event-log-header-no-title {
  justify-content: flex-end;
}

.event-log-header-text {
  display: flex;
  flex-direction: column;
  gap: 0.1rem;
}

.event-log-title {
  font-size: 0.9rem;
  font-weight: 600;
}

.event-log-subtitle {
  font-size: 0.75rem;
  color: var(--color-text-muted);
}

.event-log-refresh {
  min-height: var(--touch-min);
  min-width: var(--touch-min);
  padding: var(--space-1) var(--space-2);
  font-size: var(--font-sm);
  line-height: 1;
}

.event-log-refresh-icon {
  display: inline-block;
}

.event-log-refresh-icon.spinning {
  animation: event-log-refresh-spin 0.9s linear infinite;
}

@keyframes event-log-refresh-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

.event-log {
  background: #1e1e1e;
  color: #d4d4d4;
  font-family: 'JetBrains Mono', 'IBM Plex Mono', 'Courier New', monospace;
  font-size: 0.75rem;
  line-height: 1.5;
  padding: 0.75rem;
  border-radius: 4px;
  overflow: auto;
  white-space: pre;
}

.event-log-line {
  white-space: pre;
}

.event-log-status {
  color: #808080;
  font-style: italic;
}

.event-log-empty {
  color: #6a6a6a;
}
</style>
