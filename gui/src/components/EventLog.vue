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
  }>(),
  {
    loading: false,
    emptyText: 'No events.',
    showRefresh: false,
    title: undefined,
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
    :class="{ 'event-log-header-no-title': !props.title }"
  >
    <span v-if="props.title" class="event-log-title">{{ props.title }}</span>
    <button
      type="button"
      class="btn btn-secondary event-log-refresh"
      data-testid="event-log-refresh"
      :disabled="props.loading"
      @click="$emit('refresh')"
    >
      {{ props.loading ? 'Refreshing…' : 'Refresh' }}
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

.event-log-title {
  font-size: 0.9rem;
  font-weight: 600;
}

.event-log-refresh {
  font-size: 0.75rem;
  padding: 0.25rem 0.6rem;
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
