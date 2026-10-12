import { describe, it, expect, beforeEach, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import EventLog from '../components/EventLog.vue';

/**
 * Example tests for the embedded per-entity event panels (task 14.2).
 *
 * DeviceEdit.vue, DashboardEdit.vue, and WidgetEdit.vue each embed a single
 * <EventLog> fed by useEventLog(ref<EventQuery>({ ...entityId })), where the
 * entity id comes from route.params.id. These tests assert that:
 *   - each detail view renders an embedded EventLog panel (Req 10.1), and
 *   - each view constructs an entity-scoped query so listEvents is invoked with
 *     exactly the correct entity id key (deviceId / dashboardId / widgetId),
 *     proving the panel is bound to that entity's events (Req 10.2/10.3/10.4).
 *
 * useEventLog fetches via listEvents(query.value) on mount, so asserting the
 * listEvents call arguments is a lightweight, robust way to verify the binding
 * without depending on the full rendered DOM of each heavy view.
 *
 * Requirements: 10.1, 10.2, 10.3, 10.4
 */

// Mutable route id so each test can control route.params.id before mounting.
let routeId = '';

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: routeId } }),
  useRouter: () => ({ push: vi.fn() }),
}));

// Mock the whole api module: listEvents is the assertion target; the remaining
// stubs satisfy each view's on-mount loaders so onMounted doesn't throw.
vi.mock('../api', () => {
  class ApiError extends Error {
    status: number;
    body: unknown;
    constructor(status: number, body: unknown) {
      super(`ApiError ${status}`);
      this.status = status;
      this.body = body;
    }
  }

  return {
    ApiError,
    listEvents: vi.fn().mockResolvedValue([]),

    // DeviceEdit loaders
    getDevice: vi.fn().mockResolvedValue({
      id: 7,
      name: 'Kitchen',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorModel: '1bit-mono',
      conversionAlgorithm: 'dither',
      conversionThreshold: 128,
      imageFormat: 'png',
      screenType: null,
      renderMode: 'lazy',
      minRenderIntervalSeconds: 300,
    }),
    listDashboards: vi.fn().mockResolvedValue([]),
    // DeviceEdit now loads page 0's default via listDevicePages on mount.
    listDevicePages: vi.fn().mockResolvedValue([]),
    setPageDefault: vi.fn(),

    // DashboardEdit loaders
    getDashboard: vi.fn().mockResolvedValue({
      id: 42,
      name: 'Home',
      layoutTemplate: 'single',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
      boxBorderStyle: 'none',
      boxBorderWidth: 1,
      boxBorderColor: '#000000',
      boxBackground: 'transparent',
      refreshIntervalMinutes: 180,
    }),
    getLayoutTemplates: vi.fn().mockResolvedValue({
      single: { label: 'Single', slotCount: 1 },
    }),
    listWidgets: vi.fn().mockResolvedValue([]),
    getDashboardWidgets: vi.fn().mockResolvedValue([]),

    // WidgetEdit loaders
    getWidget: vi.fn().mockResolvedValue({
      id: 99,
      name: 'Clock',
      type: 'datetime',
      minFetchIntervalMinutes: 0,
      dataSource: 'computed',
      dailyQuota: false,
      config: {},
      previewGeneratedAt: null,
    }),

    // Referenced by views but not exercised on mount
    generateWidgetPreview: vi.fn(),
    updateDevice: vi.fn(),
    regenerateDeviceToken: vi.fn(),
    resolveImageBaseUrl: vi.fn().mockResolvedValue(''),
    updateDashboard: vi.fn(),
    assignWidgetToSlot: vi.fn(),
    removeWidgetFromSlot: vi.fn(),
    refreshDashboard: vi.fn(),
  };
});

// useConfirmDialog is used by DeviceEdit; provide a harmless stub.
vi.mock('../composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(false) }),
}));

// WidgetEdit resolves a form component from the registry; keep the widget form
// components inert so the mount stays lightweight and robust.
vi.mock('../components/widgets/index', () => ({
  WIDGET_TYPE_REGISTRY: {
    datetime: { label: 'Date/Time', component: { template: '<div />' } },
  },
}));

import { listEvents } from '../api';
import DeviceEdit from './DeviceEdit.vue';
import DashboardEdit from './DashboardEdit.vue';
import WidgetEdit from './WidgetEdit.vue';

const mockedListEvents = vi.mocked(listEvents);

// Stub the heavy WidgetFormShell child so WidgetEdit mounts without pulling in
// its full form machinery; EventLog is intentionally NOT stubbed.
const widgetStubs = {
  WidgetFormShell: {
    template:
      '<div><slot :set-type-form-ref="() => {}" :on-update-show-refresh-interval="() => {}" /></div>',
  },
};

beforeEach(() => {
  mockedListEvents.mockClear();
  mockedListEvents.mockResolvedValue([]);
});

describe('embedded per-entity event panels', () => {
  it('DeviceEdit embeds an EventLog scoped to the device id from the route', async () => {
    routeId = '7';
    const wrapper = mount(DeviceEdit);
    await flushPromises();

    expect(wrapper.findComponent(EventLog).exists()).toBe(true);
    expect(mockedListEvents).toHaveBeenCalledWith({ deviceId: 7 });
  });

  it('DashboardEdit embeds an EventLog scoped to the dashboard id from the route', async () => {
    routeId = '42';
    const wrapper = mount(DashboardEdit);
    await flushPromises();

    expect(wrapper.findComponent(EventLog).exists()).toBe(true);
    expect(mockedListEvents).toHaveBeenCalledWith({ dashboardId: 42 });
  });

  it('WidgetEdit embeds an EventLog scoped to the widget id from the route', async () => {
    routeId = '99';
    const wrapper = mount(WidgetEdit, { global: { stubs: widgetStubs } });
    await flushPromises();

    expect(wrapper.findComponent(EventLog).exists()).toBe(true);
    expect(mockedListEvents).toHaveBeenCalledWith({ widgetId: 99 });
  });
});
