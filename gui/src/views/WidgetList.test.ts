import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import WidgetList from './WidgetList.vue';
import { listWidgets, type Widget } from '../api';

/**
 * Widget list data-source badges (Req 1.4, 2.5 — Phase 1 task 1.9).
 *
 * The list renders a badge per widget derived from the backend's `dataSource`
 * classification (the single source of truth):
 *   - static   → a "static" badge
 *   - computed → a "computed" badge
 *   - remote   → the fetch-status badge (ok / error / pending)
 * Only remote widgets show the refresh interval and the "Updated:" line; static
 * and computed widgets never do (they carry no fetched data).
 *
 * `../api` (listWidgets) and vue-router are mocked so the mount is lightweight.
 */

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    listWidgets: vi.fn(),
  };
});

const listWidgetsMock = vi.mocked(listWidgets);

function makeWidget(overrides: Partial<Widget> & Pick<Widget, 'id' | 'dataSource'>): Widget {
  return {
    name: `Widget ${overrides.id}`,
    type: 'static_text',
    config: '{}',
    minFetchIntervalMinutes: 15,
    dailyQuota: false,
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    previewGeneratedAt: null,
    ...overrides,
  };
}

async function mountList() {
  const wrapper = mount(WidgetList);
  await flushPromises();
  return wrapper;
}

describe('WidgetList data-source badges (Req 1.4, 2.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders a "static" badge for a static widget and hides the refresh interval', async () => {
    listWidgetsMock.mockResolvedValue([
      makeWidget({ id: 1, dataSource: 'static', type: 'static_text' }),
    ]);
    const wrapper = await mountList();

    const row = wrapper.get('[data-testid="widget-row-1"]');
    const badge = row.get('.badge');
    expect(badge.text()).toBe('static');
    // Static widgets carry no fetched data: no interval and no "Updated:" line.
    expect(row.text()).not.toContain('min');
    expect(row.text()).not.toContain('Updated:');
  });

  it('renders a "computed" badge for a computed widget and hides the refresh interval', async () => {
    listWidgetsMock.mockResolvedValue([
      makeWidget({ id: 2, dataSource: 'computed', type: 'datetime' }),
    ]);
    const wrapper = await mountList();

    const row = wrapper.get('[data-testid="widget-row-2"]');
    expect(row.get('.badge').text()).toBe('computed');
    expect(row.text()).not.toContain('Updated:');
  });

  it('renders the fetch-status badge for a remote widget and shows the interval + Updated line', async () => {
    listWidgetsMock.mockResolvedValue([
      makeWidget({
        id: 3,
        dataSource: 'remote',
        type: 'weather',
        minFetchIntervalMinutes: 30,
        lastFetchStatus: 'ok',
        lastFetchedAt: new Date().toISOString(),
      }),
    ]);
    const wrapper = await mountList();

    const row = wrapper.get('[data-testid="widget-row-3"]');
    // Remote widgets use the fetch-status badge, not a static/computed label.
    const badge = row.get('.badge');
    expect(badge.text()).toBe('ok');
    expect(row.text()).not.toContain('static');
    expect(row.text()).not.toContain('computed');
    // Remote widgets show the minimum fetch interval ("Min X") and Updated line.
    expect(row.text()).toContain('Min 30 min');
    expect(row.text()).toContain('Updated:');
  });

  it('shows "No limit" for a remote widget whose minimum fetch interval is 0', async () => {
    listWidgetsMock.mockResolvedValue([
      makeWidget({
        id: 5,
        dataSource: 'remote',
        type: 'weather',
        minFetchIntervalMinutes: 0,
        lastFetchStatus: 'ok',
      }),
    ]);
    const wrapper = await mountList();

    const row = wrapper.get('[data-testid="widget-row-5"]');
    expect(row.text()).toContain('No limit');
    expect(row.text()).not.toContain('Min ');
  });

  it('falls back to a "pending" status badge for a remote widget with no fetch status', async () => {
    listWidgetsMock.mockResolvedValue([
      makeWidget({ id: 4, dataSource: 'remote', type: 'weather', lastFetchStatus: null }),
    ]);
    const wrapper = await mountList();

    const row = wrapper.get('[data-testid="widget-row-4"]');
    expect(row.get('.badge').text()).toBe('pending');
  });

  it('renders a distinct badge per data source across a mixed list', async () => {
    listWidgetsMock.mockResolvedValue([
      makeWidget({ id: 10, dataSource: 'static', type: 'static_text' }),
      makeWidget({ id: 11, dataSource: 'computed', type: 'countdown' }),
      makeWidget({ id: 12, dataSource: 'remote', type: 'immich', lastFetchStatus: 'error' }),
    ]);
    const wrapper = await mountList();

    expect(wrapper.get('[data-testid="widget-row-10"] .badge').text()).toBe('static');
    expect(wrapper.get('[data-testid="widget-row-11"] .badge').text()).toBe('computed');
    expect(wrapper.get('[data-testid="widget-row-12"] .badge').text()).toBe('error');
  });
});
