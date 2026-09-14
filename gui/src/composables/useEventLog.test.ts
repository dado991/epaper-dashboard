import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import type { EventQuery, TraceEvent } from '../api';
import { useEventLog } from './useEventLog';

// Mock the api module so we can control listEvents' resolved/rejected values.
vi.mock('../api', () => ({ listEvents: vi.fn() }));

// Import the mocked function after the mock is registered so we can drive it.
import { listEvents } from '../api';

const mockedListEvents = vi.mocked(listEvents);

function makeEvent(overrides: Partial<TraceEvent> = {}): TraceEvent {
  return {
    id: 1,
    eventType: 'DEVICE_ENROLLED',
    createdAt: '2024-01-01T00:00:00.000Z',
    description: 'a device was enrolled',
    deviceId: null,
    dashboardId: null,
    widgetId: null,
    ...overrides,
  };
}

describe('useEventLog', () => {
  beforeEach(() => {
    mockedListEvents.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fetches immediately on creation and stores the results', async () => {
    const data = [makeEvent({ id: 1 }), makeEvent({ id: 2 })];
    mockedListEvents.mockResolvedValueOnce(data);

    const { events, loading, error } = useEventLog(ref<EventQuery>({}));

    await flushPromises();

    expect(mockedListEvents).toHaveBeenCalledTimes(1);
    expect(events.value).toEqual(data);
    expect(loading.value).toBe(false);
    expect(error.value).toBeNull();
  });

  it('transitions loading true during the fetch and false after it resolves', async () => {
    // Control resolution manually to observe the intermediate loading state.
    let resolveFetch!: (value: TraceEvent[]) => void;
    const pending = new Promise<TraceEvent[]>((resolve) => {
      resolveFetch = resolve;
    });
    mockedListEvents.mockReturnValueOnce(pending);

    const { events, loading } = useEventLog(ref<EventQuery>({}));

    // The immediate watch runs reload synchronously up to the first await, so
    // loading should already be true before the promise resolves.
    await nextTick();
    expect(loading.value).toBe(true);

    const data = [makeEvent({ id: 42 })];
    resolveFetch(data);
    await flushPromises();

    expect(loading.value).toBe(false);
    expect(events.value).toEqual(data);
  });

  it('captures errors, clears events and stops loading on rejection', async () => {
    const failure = new Error('network down');
    mockedListEvents.mockRejectedValueOnce(failure);

    const { events, loading, error } = useEventLog(ref<EventQuery>({}));

    await flushPromises();

    expect(error.value).toBe(failure);
    expect(events.value).toEqual([]);
    expect(loading.value).toBe(false);
  });

  it('reload() re-fetches with the current query value', async () => {
    const first = [makeEvent({ id: 1 })];
    const second = [makeEvent({ id: 2 })];
    mockedListEvents.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const query = ref<EventQuery>({ eventType: 'DEVICE_ENROLLED' });
    const { events, reload } = useEventLog(query);

    await flushPromises();
    expect(mockedListEvents).toHaveBeenCalledTimes(1);
    expect(mockedListEvents).toHaveBeenLastCalledWith({ eventType: 'DEVICE_ENROLLED' });

    // Calling reload directly triggers another fetch with the current query.
    await reload();
    await flushPromises();

    expect(mockedListEvents).toHaveBeenCalledTimes(2);
    expect(mockedListEvents).toHaveBeenLastCalledWith({ eventType: 'DEVICE_ENROLLED' });
    expect(events.value).toEqual(second);
  });

  it('refetches when the query changes, passing the new query value', async () => {
    const first = [makeEvent({ id: 1 })];
    const second = [makeEvent({ id: 2 })];
    mockedListEvents.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const query = ref<EventQuery>({ deviceId: 1 });
    const { events } = useEventLog(query);

    await flushPromises();
    expect(mockedListEvents).toHaveBeenCalledTimes(1);
    expect(mockedListEvents).toHaveBeenLastCalledWith({ deviceId: 1 });

    // Replace the query value; the deep watch should trigger a refetch.
    query.value = { deviceId: 2, eventType: 'RENDER_FAILED' };
    await flushPromises();

    expect(mockedListEvents).toHaveBeenCalledTimes(2);
    expect(mockedListEvents).toHaveBeenLastCalledWith({ deviceId: 2, eventType: 'RENDER_FAILED' });
    expect(events.value).toEqual(second);
  });
});
