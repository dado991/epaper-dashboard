<script setup lang="ts">
import { computed, ref } from 'vue';
import { AppSegmented, AppSwitch } from '../controls';
import type { SegmentedOption } from '../controls/AppSegmented.vue';

type ClockDisplayStyle = 'analog' | 'digital';

// A single editable clock row. `label` and `timezone` are both required for a
// row to count; `isHome` designates the offset-reference clock. Mirrors
// ClockEntryConfig on the backend
// (backend/src/modules/widgets/providers/worldClocks.ts).
interface ClockRow {
  label: string;
  timezone: string;
  isHome: boolean;
}

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const displayStyle = ref<ClockDisplayStyle>(
  (props.initialConfig.displayStyle as ClockDisplayStyle) || 'analog',
);

// showOffset defaults on; showDate/showSeconds default off — matching the
// backend provider's config defaults.
const showOffset = ref(
  typeof props.initialConfig.showOffset === 'boolean'
    ? (props.initialConfig.showOffset as boolean)
    : true,
);
const showDate = ref((props.initialConfig.showDate as boolean) || false);
const showSeconds = ref((props.initialConfig.showSeconds as boolean) || false);

const displayStyleOptions: SegmentedOption<ClockDisplayStyle>[] = [
  { value: 'analog', label: 'Analog' },
  { value: 'digital', label: 'Digital' },
];

// Pre-populate clock rows from initialConfig. Each stored clock carries a
// label, timezone, and optional isHome flag; the editor keeps them as strings
// so the inputs bind cleanly.
function toRow(clock: unknown): ClockRow {
  const c = (clock as Record<string, unknown>) || {};
  return {
    label: typeof c.label === 'string' ? c.label : '',
    timezone: typeof c.timezone === 'string' ? c.timezone : '',
    isHome: c.isHome === true,
  };
}

function emptyRow(): ClockRow {
  return { label: '', timezone: '', isHome: false };
}

const initialClocks = Array.isArray(props.initialConfig.clocks)
  ? (props.initialConfig.clocks as unknown[]).map(toRow)
  : [];

// Always start with at least one row so the editor is usable for a new widget.
const clocks = ref<ClockRow[]>(initialClocks.length ? initialClocks : [emptyRow()]);

// Ensure exactly one home flag: the first flagged row wins; if none is flagged,
// the first row defaults to home (Req 3.4). This normalizes both the
// pre-populated state and any config that lost/duplicated the flag.
function normalizeHome() {
  const homeIndex = clocks.value.findIndex((c) => c.isHome);
  const resolved = homeIndex === -1 ? 0 : homeIndex;
  clocks.value.forEach((c, i) => {
    c.isHome = i === resolved;
  });
}
normalizeHome();

function addClock() {
  clocks.value.push(emptyRow());
}

function removeClock(index: number) {
  clocks.value.splice(index, 1);
  // Keep at least one row present for editing.
  if (clocks.value.length === 0) {
    clocks.value.push(emptyRow());
  }
  // Removing the home row leaves nothing flagged; re-home the first row.
  normalizeHome();
}

// Selecting the home radio on a row moves the home flag there — only one clock
// is ever home at a time (Req 3.4).
function setHome(index: number) {
  clocks.value.forEach((c, i) => {
    c.isHome = i === index;
  });
}

// Client-side validation (Req 3.2): a row is "incomplete" when exactly one of
// its label/timezone is filled — a partially-filled row. Fully empty rows are
// dropped on save and fully-filled rows are valid. Any incomplete row blocks
// save with an inline message, mirroring ImmichForm's dateRangeError → throw
// pattern.
const incompleteRow = computed(() =>
  clocks.value.some((c) => {
    const hasLabel = c.label.trim().length > 0;
    const hasTz = c.timezone.trim().length > 0;
    return hasLabel !== hasTz;
  }),
);

const noClockAttempted = ref(false);
// True when the browser's Intl database knows the zone (same check the backend
// uses at render time).
function isKnownTimeZone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
const validationError = computed(() => {
  if (incompleteRow.value) {
    return 'Each clock needs both a label and a time zone. Complete or remove any partially-filled row.';
  }
  const badZone = clocks.value.find(
    (c) => c.timezone.trim().length > 0 && !isKnownTimeZone(c.timezone.trim()),
  );
  if (badZone) {
    return `"${badZone.timezone.trim()}" is not a valid IANA time zone (for example Europe/Rome).`;
  }
  // A brand-new widget starts with one empty row; only complain about having
  // no clock after a save attempt.
  if (
    noClockAttempted.value &&
    !clocks.value.some((c) => c.label.trim().length > 0 && c.timezone.trim().length > 0)
  ) {
    return 'Add at least one clock with a label and a time zone.';
  }
  return '';
});

// Emits the WorldClocksConfig contract: an ordered clocks list plus the display
// style and toggles. Only fully-filled rows are kept; the isHome flag is
// preserved on the resolved home clock (or the first kept clock if the home row
// was empty and dropped).
function buildConfig(): Record<string, unknown> {
  // Block save with a validation message when a row is incomplete. The
  // WidgetFormShell invokes buildConfig() inside its submit try/catch, so
  // throwing here prevents the widget from being saved (Req 3.2). The inline
  // message below shows the user exactly what to fix.
  noClockAttempted.value = true;
  if (validationError.value) {
    throw new Error(validationError.value);
  }

  const filled = clocks.value
    .map((row) => ({
      label: row.label.trim(),
      timezone: row.timezone.trim(),
      isHome: row.isHome,
    }))
    .filter((row) => row.label.length > 0 && row.timezone.length > 0);

  // Ensure the kept clocks carry exactly one home flag. If the flagged row was
  // empty and dropped, fall back to the first kept clock.
  const hasHome = filled.some((row) => row.isHome);
  const resolvedClocks = filled.map((row, index) => {
    const entry: Record<string, unknown> = {
      label: row.label,
      timezone: row.timezone,
    };
    const isHome = hasHome ? row.isHome : index === 0;
    if (isHome) {
      entry.isHome = true;
    }
    return entry;
  });

  return {
    clocks: resolvedClocks,
    displayStyle: displayStyle.value,
    showOffset: showOffset.value,
    showDate: showDate.value,
    showSeconds: showSeconds.value,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="world-clocks-form">
    <div class="form-group">
      <label id="cfg-wc-display-style-label">Display style</label>
      <AppSegmented
        v-model="displayStyle"
        :options="displayStyleOptions"
        aria-label="Display style"
        data-testid="widget-cfg-wc-display-style"
      />
      <p class="help-text">
        Analog draws round clock faces; digital shows a numeric list. The analog hands reflect the
        time at the last refresh — they do not tick live.
      </p>
    </div>

    <div class="form-group">
      <label id="cfg-wc-clocks-label">Clocks</label>
      <p class="help-text">
        Add the clocks to display. Each clock needs a label and an IANA time zone (e.g.
        <code>Europe/Rome</code>). The home clock is the reference every other clock's offset is
        measured against.
      </p>

      <div class="clock-rows" data-testid="widget-cfg-wc-clocks">
        <div
          v-for="(clock, index) in clocks"
          :key="index"
          class="clock-row"
          data-testid="widget-cfg-wc-clock-row"
        >
          <div class="clock-fields">
            <div class="clock-field">
              <label :for="`cfg-wc-clock-label-${index}`">Label</label>
              <input
                :id="`cfg-wc-clock-label-${index}`"
                v-model="clock.label"
                type="text"
                placeholder="Rome"
                :data-testid="`widget-cfg-wc-clock-label-${index}`"
              />
            </div>
            <div class="clock-field">
              <label :for="`cfg-wc-clock-tz-${index}`">Time zone (IANA)</label>
              <input
                :id="`cfg-wc-clock-tz-${index}`"
                v-model="clock.timezone"
                type="text"
                placeholder="Europe/Rome"
                :data-testid="`widget-cfg-wc-clock-tz-${index}`"
              />
            </div>
            <div class="clock-field clock-field-home">
              <label :for="`cfg-wc-clock-home-${index}`">Home</label>
              <input
                :id="`cfg-wc-clock-home-${index}`"
                type="radio"
                name="wc-home-clock"
                :checked="clock.isHome"
                :data-testid="`widget-cfg-wc-clock-home-${index}`"
                @change="setHome(index)"
              />
            </div>
          </div>
          <button
            type="button"
            class="btn btn-secondary clock-remove"
            :data-testid="`widget-cfg-wc-clock-remove-${index}`"
            @click="removeClock(index)"
          >
            Remove
          </button>
        </div>
      </div>

      <button
        type="button"
        class="btn btn-secondary"
        data-testid="widget-cfg-wc-clock-add"
        @click="addClock"
      >
        Add clock
      </button>

      <p
        v-if="validationError"
        class="validation-error"
        data-testid="widget-cfg-wc-validation-error"
      >
        {{ validationError }}
      </p>
    </div>

    <div class="form-group">
      <label>Display options</label>
      <div class="toggle-group">
        <AppSwitch
          v-model="showOffset"
          label="Show offset & day-relative line"
          data-testid="widget-cfg-wc-show-offset"
        />
        <AppSwitch
          v-model="showDate"
          label="Show local date"
          data-testid="widget-cfg-wc-show-date"
        />
        <AppSwitch
          v-model="showSeconds"
          label="Show seconds"
          data-testid="widget-cfg-wc-show-seconds"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
input[type='text'] {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
  font-family: inherit;
}

.help-text {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
  margin: var(--space-1) 0 var(--space-2);
}

.help-text code {
  font-family: monospace;
  font-size: 0.9em;
}

.clock-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
}

.clock-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.clock-fields {
  flex: 1;
  display: flex;
  gap: var(--space-3);
  flex-wrap: wrap;
  align-items: flex-end;
}

.clock-field {
  flex: 1;
  min-width: 8rem;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.clock-field-home {
  flex: none;
  min-width: 0;
  align-items: center;
}

.clock-field label {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.clock-field-home input[type='radio'] {
  width: var(--touch-min);
  height: var(--touch-min);
  cursor: pointer;
}

.clock-remove {
  flex: none;
}

.toggle-group {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.validation-error {
  color: var(--color-danger);
  font-size: var(--font-sm);
  margin: var(--space-2) 0 0;
}

@media (max-width: 768px) {
  .clock-row {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
