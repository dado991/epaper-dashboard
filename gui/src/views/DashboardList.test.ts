import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import DashboardList from './DashboardList.vue';
import { listDashboards, listLayouts, type Dashboard } from '../api';

/**
 * Stale dashboard thumbnail state (Req 2.11, 2.12).
 *
 * A card whose `previewStale` is true shows its existing thumbnail blurred with
 * an "Updating…" status overlay while the `preview.png` GET (which regenerates
 * server-side) runs. The img `load` event drops the blur/overlay locally with
 * no list refetch.
 */

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    listDashboards: vi.fn(),
    listLayouts: vi.fn(),
  };
});

const listDashboardsMock = vi.mocked(listDashboards);
const listLayoutsMock = vi.mocked(listLayouts);

function makeDashboard(overrides: Partial<Dashboard> & Pick<Dashboard, 'id'>): Dashboard {
  return {
    name: `Dashboard ${overrides.id}`,
    layoutId: 1,
    orientation: 'landscape',
    boxBorderStyle: 'none',
    boxBorderWidth: 1,
    boxBorderColor: '#000000',
    boxBackground: 'transparent',
    refreshIntervalMinutes: 180,
    previewGeneratedAt: '2026-01-01T00:00:00.000Z',
    previewStale: false,
    ...overrides,
  };
}

async function mountList(dashboards: Dashboard[]) {
  listDashboardsMock.mockResolvedValue(dashboards);
  listLayoutsMock.mockResolvedValue([]);
  const wrapper = mount(DashboardList);
  await flushPromises();
  return wrapper;
}

describe('DashboardList stale thumbnail state (Req 2.12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('blurs the thumbnail and shows an "Updating…" status overlay when stale', async () => {
    const wrapper = await mountList([makeDashboard({ id: 1, previewStale: true })]);

    const img = wrapper.get('[data-testid="dashboard-row-1"] img');
    expect(img.classes()).toContain('preview-img--updating');
    expect(img.attributes('loading')).toBe('lazy');

    const overlay = wrapper.get('[data-testid="dashboard-preview-updating-1"]');
    expect(overlay.text()).toBe('Updating…');
    expect(overlay.attributes('role')).toBe('status');
    expect(overlay.attributes('aria-busy')).toBe('true');
  });

  it('drops the blur and overlay on img load without refetching the list', async () => {
    const wrapper = await mountList([makeDashboard({ id: 1, previewStale: true })]);
    const srcBefore = wrapper.get('[data-testid="dashboard-row-1"] img').attributes('src');

    await wrapper.get('[data-testid="dashboard-row-1"] img').trigger('load');

    const img = wrapper.get('[data-testid="dashboard-row-1"] img');
    expect(img.classes()).not.toContain('preview-img--updating');
    expect(wrapper.find('[data-testid="dashboard-preview-updating-1"]').exists()).toBe(false);
    // Same src (no second request) and no list refetch.
    expect(img.attributes('src')).toBe(srcBefore);
    expect(listDashboardsMock).toHaveBeenCalledTimes(1);
  });

  it('cache-busts a stale thumbnail with a timestamp distinct from previewGeneratedAt', async () => {
    const wrapper = await mountList([
      makeDashboard({ id: 1, previewStale: true }),
      makeDashboard({ id: 2, previewStale: false }),
    ]);

    const stale = wrapper.get('[data-testid="dashboard-row-1"] img').attributes('src')!;
    const fresh = wrapper.get('[data-testid="dashboard-row-2"] img').attributes('src')!;

    const generated = encodeURIComponent('2026-01-01T00:00:00.000Z');
    expect(fresh).toBe(`/api/dashboards/2/preview.png?t=${generated}`);
    expect(stale).toMatch(
      new RegExp(`^/api/dashboards/1/preview\\.png\\?t=${generated}-\\d{10,}$`),
    );
  });

  it('shows no overlay or blur when the thumbnail is not stale', async () => {
    const wrapper = await mountList([makeDashboard({ id: 2, previewStale: false })]);

    const img = wrapper.get('[data-testid="dashboard-row-2"] img');
    expect(img.classes()).not.toContain('preview-img--updating');
    expect(wrapper.find('[data-testid="dashboard-preview-updating-2"]').exists()).toBe(false);
  });

  it('only settles the card whose image loaded', async () => {
    const wrapper = await mountList([
      makeDashboard({ id: 1, previewStale: true }),
      makeDashboard({ id: 3, previewStale: true }),
    ]);

    await wrapper.get('[data-testid="dashboard-row-1"] img').trigger('load');

    expect(wrapper.find('[data-testid="dashboard-preview-updating-1"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="dashboard-preview-updating-3"]').exists()).toBe(true);
  });
});
