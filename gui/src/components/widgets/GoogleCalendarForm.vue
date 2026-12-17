<script setup lang="ts">
import { ref } from 'vue';
import TypographyControls, { type TypographyConfig } from '../TypographyControls.vue';
import { AppSelect, AppSwitch } from '../controls';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

// --- Connection / data window ---
const icsUrl = ref((props.initialConfig.icsUrl as string) || '');
const maxEvents = ref<number>(
  typeof props.initialConfig.maxEvents === 'number'
    ? (props.initialConfig.maxEvents as number)
    : 10,
);
const daysAhead = ref<number>(
  typeof props.initialConfig.daysAhead === 'number' ? (props.initialConfig.daysAhead as number) : 7,
);

// --- Arrangement / content (defaults preserve the legacy layout) ---
const groupByDate = ref((props.initialConfig.groupByDate as boolean) ?? true);
const showTime = ref((props.initialConfig.showTime as boolean) ?? true);
const showLocation = ref((props.initialConfig.showLocation as boolean) ?? true);
const timeFormat = ref<'24h' | '12h'>((props.initialConfig.timeFormat as '24h' | '12h') || '24h');
const timePosition = ref<'before' | 'above' | 'hidden'>(
  (props.initialConfig.timePosition as 'before' | 'above' | 'hidden') || 'before',
);
const layoutDensity = ref<'comfortable' | 'compact'>(
  (props.initialConfig.layoutDensity as 'comfortable' | 'compact') || 'comfortable',
);

// --- Appearance ---
const headerDivider = ref((props.initialConfig.headerDivider as boolean) ?? true);
const headerDividerColor = ref((props.initialConfig.headerDividerColor as string) || '#cccccc');
const dateHeaderFormat = ref<'weekday-short' | 'weekday-long' | 'numeric'>(
  (props.initialConfig.dateHeaderFormat as 'weekday-short' | 'weekday-long' | 'numeric') ||
    'weekday-short',
);

// --- Typography (per region; empty = keep the legacy default look) ---
const headerTypography = ref<TypographyConfig>({
  ...((props.initialConfig.headerTypography as TypographyConfig) || {}),
});
const eventTypography = ref<TypographyConfig>({
  ...((props.initialConfig.eventTypography as TypographyConfig) || {}),
});
const timeTypography = ref<TypographyConfig>({
  ...((props.initialConfig.timeTypography as TypographyConfig) || {}),
});
const locationTypography = ref<TypographyConfig>({
  ...((props.initialConfig.locationTypography as TypographyConfig) || {}),
});

const TIME_FORMAT_OPTIONS = [
  { value: '24h' as const, label: '24-hour (14:30)' },
  { value: '12h' as const, label: '12-hour (2:30 PM)' },
];
const TIME_POSITION_OPTIONS = [
  { value: 'before' as const, label: 'Before title (inline)' },
  { value: 'above' as const, label: 'Above title' },
  { value: 'hidden' as const, label: 'Hidden' },
];
const DENSITY_OPTIONS = [
  { value: 'comfortable' as const, label: 'Comfortable' },
  { value: 'compact' as const, label: 'Compact' },
];
const DATE_HEADER_OPTIONS = [
  { value: 'weekday-short' as const, label: 'Short weekday (Mon, Jan 6)' },
  { value: 'weekday-long' as const, label: 'Long weekday (Monday, Jan 6)' },
  { value: 'numeric' as const, label: 'Numeric (1/6/2026)' },
];

// Collapsible section state. Sections start collapsed so the form stays short;
// the ICS URL and data window stay always-visible at the top.
const showArrangement = ref(false);
const showAppearance = ref(false);
const showTypography = ref(false);

// Per-region typography editors are individually collapsible inside the
// Typography section, since each is tall.
const openTypoRegion = ref<'header' | 'event' | 'time' | 'location' | null>(null);
function toggleTypoRegion(region: 'header' | 'event' | 'time' | 'location') {
  openTypoRegion.value = openTypoRegion.value === region ? null : region;
}

// Shown only after a save/preview attempt with a missing or malformed URL.
const icsUrlError = ref('');
function validateIcsUrl(raw: string): string {
  const value = raw.trim();
  if (!value) return 'Enter the private iCal (.ics) URL.';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'The calendar URL must start with http:// or https://.';
    }
  } catch {
    return 'The calendar URL is not valid.';
  }
  return '';
}
function buildConfig(): Record<string, unknown> {
  icsUrlError.value = validateIcsUrl(icsUrl.value);
  if (icsUrlError.value) {
    throw new Error(icsUrlError.value);
  }
  return {
    icsUrl: icsUrl.value.trim(),
    maxEvents: Number(maxEvents.value),
    daysAhead: Number(daysAhead.value),
    // Arrangement / content
    groupByDate: groupByDate.value,
    showTime: showTime.value,
    showLocation: showLocation.value,
    timeFormat: timeFormat.value,
    timePosition: timePosition.value,
    layoutDensity: layoutDensity.value,
    // Appearance
    headerDivider: headerDivider.value,
    headerDividerColor: headerDividerColor.value,
    dateHeaderFormat: dateHeaderFormat.value,
    // Typography (per region)
    headerTypography: { ...headerTypography.value },
    eventTypography: { ...eventTypography.value },
    timeTypography: { ...timeTypography.value },
    locationTypography: { ...locationTypography.value },
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="google-calendar-form">
    <div class="form-group">
      <label for="cfg-ics-url">Private iCal (.ics) URL</label>
      <input
        id="cfg-ics-url"
        v-model="icsUrl"
        type="url"
        data-testid="widget-cfg-ics-url"
        placeholder="https://calendar.google.com/calendar/ical/..."
      />
      <p v-if="icsUrlError" class="validation-error" data-testid="widget-cfg-ics-url-error">
        {{ icsUrlError }}
      </p>
    </div>

    <div class="form-row">
      <div class="form-group">
        <label for="cfg-max-events">Max events</label>
        <input
          id="cfg-max-events"
          v-model.number="maxEvents"
          type="number"
          min="1"
          max="100"
          data-testid="widget-cfg-max-events"
        />
      </div>
      <div class="form-group">
        <label for="cfg-days-ahead">Days ahead</label>
        <input
          id="cfg-days-ahead"
          v-model.number="daysAhead"
          type="number"
          min="1"
          max="365"
          data-testid="widget-cfg-days-ahead"
        />
      </div>
    </div>

    <div class="section">
      <button
        type="button"
        class="section-toggle"
        :aria-expanded="showArrangement"
        data-testid="cfg-section-arrangement"
        @click="showArrangement = !showArrangement"
      >
        <span class="toggle-icon">{{ showArrangement ? '▾' : '▸' }}</span>
        Arrangement
        <span class="section-help-inline">Grouping, time, density</span>
      </button>

      <div v-if="showArrangement" class="section-body">
        <div class="switch-row">
          <label>Group by date</label>
          <AppSwitch v-model="groupByDate" label="Group by date" data-testid="cfg-group-by-date" />
        </div>
        <div class="switch-row">
          <label>Show time</label>
          <AppSwitch v-model="showTime" label="Show time" data-testid="cfg-show-time" />
        </div>
        <div class="switch-row">
          <label>Show location</label>
          <AppSwitch v-model="showLocation" label="Show location" data-testid="cfg-show-location" />
        </div>

        <div class="form-group">
          <label>Time format</label>
          <AppSelect
            v-model="timeFormat"
            :options="TIME_FORMAT_OPTIONS"
            data-testid="cfg-time-format"
          />
        </div>
        <div class="form-group">
          <label>Time position</label>
          <AppSelect
            v-model="timePosition"
            :options="TIME_POSITION_OPTIONS"
            data-testid="cfg-time-position"
          />
        </div>
        <div class="form-group">
          <label>Density</label>
          <AppSelect v-model="layoutDensity" :options="DENSITY_OPTIONS" data-testid="cfg-density" />
        </div>
      </div>
    </div>

    <div class="section">
      <button
        type="button"
        class="section-toggle"
        :aria-expanded="showAppearance"
        data-testid="cfg-section-appearance"
        @click="showAppearance = !showAppearance"
      >
        <span class="toggle-icon">{{ showAppearance ? '▾' : '▸' }}</span>
        Appearance
        <span class="section-help-inline">Date header, divider</span>
      </button>

      <div v-if="showAppearance" class="section-body">
        <div class="form-group">
          <label>Date header format</label>
          <AppSelect
            v-model="dateHeaderFormat"
            :options="DATE_HEADER_OPTIONS"
            data-testid="cfg-date-header-format"
          />
        </div>
        <div class="switch-row">
          <label>Header divider line</label>
          <AppSwitch
            v-model="headerDivider"
            label="Header divider line"
            data-testid="cfg-header-divider"
          />
        </div>
        <div v-if="headerDivider" class="form-group">
          <label for="cfg-divider-color">Divider color</label>
          <input
            id="cfg-divider-color"
            v-model="headerDividerColor"
            type="color"
            data-testid="cfg-divider-color"
          />
        </div>
      </div>
    </div>

    <div class="section">
      <button
        type="button"
        class="section-toggle"
        :aria-expanded="showTypography"
        data-testid="cfg-section-typography"
        @click="showTypography = !showTypography"
      >
        <span class="toggle-icon">{{ showTypography ? '▾' : '▸' }}</span>
        Typography
        <span class="section-help-inline">Fonts per text region</span>
      </button>

      <div v-if="showTypography" class="section-body typo-regions">
        <div class="typo-region">
          <button
            type="button"
            class="region-toggle"
            :aria-expanded="openTypoRegion === 'header'"
            data-testid="cfg-typo-header"
            @click="toggleTypoRegion('header')"
          >
            <span class="toggle-icon">{{ openTypoRegion === 'header' ? '▾' : '▸' }}</span>
            Date header
          </button>
          <TypographyControls v-if="openTypoRegion === 'header'" v-model="headerTypography" />
        </div>

        <div class="typo-region">
          <button
            type="button"
            class="region-toggle"
            :aria-expanded="openTypoRegion === 'event'"
            data-testid="cfg-typo-event"
            @click="toggleTypoRegion('event')"
          >
            <span class="toggle-icon">{{ openTypoRegion === 'event' ? '▾' : '▸' }}</span>
            Event title
          </button>
          <TypographyControls v-if="openTypoRegion === 'event'" v-model="eventTypography" />
        </div>

        <div class="typo-region">
          <button
            type="button"
            class="region-toggle"
            :aria-expanded="openTypoRegion === 'time'"
            data-testid="cfg-typo-time"
            @click="toggleTypoRegion('time')"
          >
            <span class="toggle-icon">{{ openTypoRegion === 'time' ? '▾' : '▸' }}</span>
            Time
          </button>
          <TypographyControls v-if="openTypoRegion === 'time'" v-model="timeTypography" />
        </div>

        <div class="typo-region">
          <button
            type="button"
            class="region-toggle"
            :aria-expanded="openTypoRegion === 'location'"
            data-testid="cfg-typo-location"
            @click="toggleTypoRegion('location')"
          >
            <span class="toggle-icon">{{ openTypoRegion === 'location' ? '▾' : '▸' }}</span>
            Location
          </button>
          <TypographyControls v-if="openTypoRegion === 'location'" v-model="locationTypography" />
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.validation-error {
  color: var(--color-danger);
  font-size: var(--font-sm);
  margin: var(--space-2) 0 0;
}
.google-calendar-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.form-row {
  display: flex;
  gap: var(--space-3);
}

.form-row .form-group {
  flex: 1;
}

.section-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-min);
  background: none;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  font-size: var(--font-md);
  font-weight: 600;
  cursor: pointer;
  width: 100%;
  text-align: left;
  color: var(--color-text);
}

.section-toggle:hover {
  background: var(--color-surface-alt);
}

.toggle-icon {
  font-size: var(--font-sm);
  width: 1rem;
  text-align: center;
}

.section-help-inline {
  font-weight: 400;
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  margin-left: auto;
}

.section-body {
  margin-top: var(--space-3);
  padding-left: var(--space-1);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.typo-regions {
  gap: var(--space-2);
}

.typo-region {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.region-toggle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--touch-min);
  background: none;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-2);
  font-size: var(--font-sm);
  font-weight: 500;
  cursor: pointer;
  width: 100%;
  text-align: left;
  color: var(--color-text);
}

.region-toggle:hover {
  background: var(--color-surface-alt);
}

input[type='url'],
input[type='number'] {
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

input[type='color'] {
  width: 3rem;
  min-height: var(--touch-min);
  padding: 2px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}
</style>
