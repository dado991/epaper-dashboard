<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
// v14 exposes VueDatePicker as a named export in its type definitions
// (there is no default export in the .d.ts), so import it by name.
import { VueDatePicker } from '@vuepic/vue-datepicker';
import '@vuepic/vue-datepicker/dist/main.css';
import { enUS, it } from 'date-fns/locale';
import { getSettings, listDevices, listEventTypes, type Device, type EventQuery } from '../api';
import { useEventLog } from '../composables/useEventLog';
import EventLog from '../components/EventLog.vue';
import { AppSelect } from '../components/controls';

// Reactive query driving the event fetch. Replaced (not mutated) on every
// filter change so the deep watch in useEventLog fires and re-queries.
const query = ref<EventQuery>({});

const { events, loading, reload } = useEventLog(query);

// --- Filter option sources ---
const eventTypes = ref<string[]>([]);
const devices = ref<Device[]>([]);
const optionsError = ref('');

async function loadFilterOptions() {
  optionsError.value = '';
  try {
    const [typesResult, deviceList] = await Promise.all([listEventTypes(), listDevices()]);
    eventTypes.value = typesResult.types;
    devices.value = deviceList;
  } catch {
    optionsError.value = 'Failed to load filter options';
  }
}

onMounted(loadFilterOptions);

// --- Date picker locale ---
// The input/display format is fixed to `yyyy-MM-dd HH:mm` (ISO-ish, matching
// the event log's ISO-style datetime) regardless of the app locale. Only the
// calendar label language (month/day names) follows the global `locale`.
const pickerLocale = ref(enUS);

onMounted(async () => {
  try {
    const settings = await getSettings();
    pickerLocale.value = settings.locale === 'it' ? it : enUS;
  } catch {
    // Silently keep the enUS default — a settings load failure must not break
    // the filter controls.
  }
});

// --- Filter control state ---
const eventType = ref('');
const deviceId = ref('');
const fromDate = ref<Date | null>(null);
const toDate = ref<Date | null>(null);

// AppSelect option lists (styled native <select>). A leading "All" entry keeps
// the previous no-filter behavior; values stay strings so applyFilters' query
// mapping is unchanged.
const eventTypeOptions = computed<{ value: string; label: string }[]>(() => [
  { value: '', label: 'All' },
  ...eventTypes.value.map((type) => ({ value: type, label: type })),
]);

const deviceOptions = computed<{ value: string; label: string }[]>(() => [
  { value: '', label: 'All' },
  ...devices.value.map((device) => ({ value: String(device.id), label: device.name })),
]);

/**
 * Converts a picker Date to an ISO string, or undefined when the picker is
 * cleared (null means "no bound").
 */
function toIso(value: Date | null): string | undefined {
  if (!value) return undefined;
  if (Number.isNaN(value.getTime())) return undefined;
  return value.toISOString();
}

/**
 * Rebuilds the query object from the current control state. Assigning a brand
 * new object triggers the deep watcher in useEventLog, which re-queries so only
 * matching events are shown.
 */
function applyFilters() {
  const next: EventQuery = {};
  if (eventType.value) next.eventType = eventType.value;
  if (deviceId.value) next.deviceId = Number(deviceId.value);
  const from = toIso(fromDate.value);
  if (from !== undefined) next.from = from;
  const to = toIso(toDate.value);
  if (to !== undefined) next.to = to;
  query.value = next;
}
</script>

<template>
  <div class="container">
    <h1>Events</h1>

    <div v-if="optionsError" class="error-msg" data-testid="events-options-error">
      {{ optionsError }}
    </div>

    <section class="filters" data-testid="events-filters">
      <div class="form-group">
        <label id="events-filter-type-label">Event Type</label>
        <AppSelect
          v-model="eventType"
          :options="eventTypeOptions"
          data-testid="events-filter-type"
          @update:model-value="applyFilters"
        />
      </div>

      <div class="form-group">
        <label id="events-filter-device-label">Device</label>
        <AppSelect
          v-model="deviceId"
          :options="deviceOptions"
          data-testid="events-filter-device"
          @update:model-value="applyFilters"
        />
      </div>

      <div class="form-group">
        <label for="events-filter-from">From</label>
        <div data-testid="events-filter-from">
          <VueDatePicker
            id="events-filter-from"
            v-model="fromDate"
            :formats="{ input: 'yyyy-MM-dd HH:mm' }"
            :time-config="{ is24: true, enableSeconds: false }"
            :locale="pickerLocale"
            text-input
            auto-apply
            :clearable="true"
            @update:model-value="applyFilters"
          />
        </div>
      </div>

      <div class="form-group">
        <label for="events-filter-to">To</label>
        <div data-testid="events-filter-to">
          <VueDatePicker
            id="events-filter-to"
            v-model="toDate"
            :formats="{ input: 'yyyy-MM-dd HH:mm' }"
            :time-config="{ is24: true, enableSeconds: false }"
            :locale="pickerLocale"
            text-input
            auto-apply
            :clearable="true"
            @update:model-value="applyFilters"
          />
        </div>
      </div>

      <div class="form-group events-refresh-group">
        <button
          type="button"
          class="btn btn-secondary events-refresh"
          data-testid="events-refresh"
          :disabled="loading"
          aria-label="Refresh"
          title="Refresh"
          @click="reload"
        >
          <span aria-hidden="true">↻</span>
        </button>
      </div>
    </section>

    <EventLog
      :events="events"
      :loading="loading"
      empty-text="No events match the current filters."
    />
  </div>
</template>

<style scoped>
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4);
  margin-bottom: var(--space-4);
}

.filters .form-group {
  margin-bottom: 0;
}

/* Bottom-align the refresh button with the inputs (not the labels) so it lines
   up on the same row as the filter controls. */
.events-refresh-group {
  display: flex;
  align-items: flex-end;
}

.events-refresh {
  min-height: var(--touch-min);
  min-width: var(--touch-min);
  font-size: var(--font-md);
  line-height: 1;
}
</style>
