import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import EventsView from './EventsView.vue';
import { listEventTypes, listDevices, listEvents } from '../api';
import type { Device } from '../api';

/**
 * Example tests for the Events page.
 *
 * EventsView renders the four filter controls (event type, device, from, to)
 * and feeds a useEventLog-driven EventLog child. On mount it loads the type and
 * device option sources from the API; useEventLog imports listEvents from the
 * same module, so mocking ../api covers both the view and the composable.
 *
 * Requirements: 9.2 (filter controls present), 9.7 (empty-state shown).
 */

vi.mock('../api', () => ({
  listEventTypes: vi.fn(),
  listDevices: vi.fn(),
  listEvents: vi.fn(),
}));

const listEventTypesMock = vi.mocked(listEventTypes);
const listDevicesMock = vi.mocked(listDevices);
const listEventsMock = vi.mocked(listEvents);

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: 1,
    name: 'Dev1',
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
    createdAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

/** Flush onMounted async loads and the useEventLog immediate watch. */
async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

describe('EventsView', () => {
  beforeEach(() => {
    listEventTypesMock.mockResolvedValue({ types: ['image-download', 'device-created'] });
    listDevicesMock.mockResolvedValue([
      makeDevice({ id: 1, name: 'Dev1' }),
      makeDevice({ id: 2, name: 'Dev2' }),
    ]);
    listEventsMock.mockResolvedValue([]);
  });

  it('renders the time-range, device, and event-type filter controls (Req 9.2)', async () => {
    const wrapper = mount(EventsView);
    await settle();

    // The four filter controls exist by data-testid.
    expect(get(wrapper, 'events-filter-type').exists()).toBe(true);
    expect(get(wrapper, 'events-filter-device').exists()).toBe(true);
    expect(get(wrapper, 'events-filter-from').exists()).toBe(true);
    expect(get(wrapper, 'events-filter-to').exists()).toBe(true);

    // The type select is populated from listEventTypes ("All" + 2 types).
    const typeOptions = get(wrapper, 'events-filter-type').findAll('option');
    expect(typeOptions).toHaveLength(3);
    expect(typeOptions.map((o) => o.text())).toContain('image-download');
    expect(typeOptions.map((o) => o.text())).toContain('device-created');

    // The device select is populated from listDevices ("All" + 2 devices).
    const deviceOptions = get(wrapper, 'events-filter-device').findAll('option');
    expect(deviceOptions).toHaveLength(3);
    expect(deviceOptions.map((o) => o.text())).toContain('Dev1');
    expect(deviceOptions.map((o) => o.text())).toContain('Dev2');
  });

  it('shows the EventLog empty-state when there are no matching events (Req 9.7)', async () => {
    listEventsMock.mockResolvedValue([]);

    const wrapper = mount(EventsView);
    await settle();

    // The child EventLog renders its empty-state (mounted, not stubbed).
    const empty = wrapper.find('[data-testid="event-log-empty"]');
    expect(empty.exists()).toBe(true);
    expect(wrapper.findAll('.event-log-line')).toHaveLength(0);
  });

  it('renders a page-level refresh button in the filters row that reloads on click', async () => {
    const wrapper = mount(EventsView);
    await settle();

    // The refresh button lives on the filters row (not EventLog's header,
    // which is no longer rendered on this page).
    const refresh = get(wrapper, 'events-refresh');
    expect(refresh.exists()).toBe(true);
    expect(wrapper.find('[data-testid="event-log-refresh"]').exists()).toBe(false);

    const callsBefore = listEventsMock.mock.calls.length;
    await refresh.trigger('click');
    await settle();
    expect(listEventsMock.mock.calls.length).toBeGreaterThan(callsBefore);
  });
});
