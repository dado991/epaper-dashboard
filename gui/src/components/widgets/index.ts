import { defineAsyncComponent, type Component } from 'vue';

export interface WidgetTypeEntry {
  label: string;
  component: Component;
}

export const WIDGET_TYPE_REGISTRY: Record<string, WidgetTypeEntry> = {
  static_text: {
    label: 'Static Text',
    component: defineAsyncComponent(() => import('./StaticTextForm.vue')),
  },
  static_image: {
    label: 'Static Image',
    component: defineAsyncComponent(() => import('./StaticImageForm.vue')),
  },
  datetime: {
    label: 'Date/Time',
    component: defineAsyncComponent(() => import('./DatetimeForm.vue')),
  },
  countdown: {
    label: 'Countdown',
    component: defineAsyncComponent(() => import('./CountdownForm.vue')),
  },
  google_calendar: {
    label: 'Google Calendar',
    component: defineAsyncComponent(() => import('./GoogleCalendarForm.vue')),
  },
  immich: {
    label: 'Immich',
    component: defineAsyncComponent(() => import('./ImmichForm.vue')),
  },
  weather: {
    label: 'Weather',
    component: defineAsyncComponent(() => import('./WeatherForm.vue')),
  },
  home_assistant: {
    label: 'Home Assistant',
    component: defineAsyncComponent(() => import('./HomeAssistantForm.vue')),
  },
  world_clocks: {
    label: 'World Clocks',
    component: defineAsyncComponent(() => import('./WorldClocksForm.vue')),
  },
  finance: {
    label: 'Finance',
    component: defineAsyncComponent(() => import('./FinanceForm.vue')),
  },
};

export const WIDGET_TYPES = Object.entries(WIDGET_TYPE_REGISTRY).map(([value, { label }]) => ({
  value,
  label,
}));
