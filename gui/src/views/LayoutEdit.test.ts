import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import LayoutEdit from './LayoutEdit.vue';
import {
  getLayout,
  getLayoutDashboards,
  getLayoutTemplates,
  listLayouts,
  updateLayout,
  ApiError,
  type Layout,
  type LayoutDashboardRef,
  type LayoutTemplate,
} from '../api';

/**
 * View tests for LayoutEdit's In_Use_Warning (Flexible Layouts).
 *
 * Covers: a referenced layout shows the warning with its count (7.1); the
 * warning is collapsed by default and expands on demand (7.2); expanding lists
 * referencing dashboard names in API order (7.3); zero references → no warning
 * (7.4); a references fetch failure shows an explicit error and never an
 * empty/"unreferenced" warning (7.6).
 *
 * `../api` is mocked and vue-router's useRoute/useRouter are stubbed so the
 * view mounts without a backend or router. `listDevices` (used by the embedded
 * Divider_Editor) is left inert.
 *
 * Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.6
 */

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: '5' } }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    getLayout: vi.fn(),
    getLayoutDashboards: vi.fn(),
    getLayoutTemplates: vi.fn(),
    listLayouts: vi.fn(),
    updateLayout: vi.fn(),
    listDevices: vi.fn().mockResolvedValue([]),
  };
});

const getLayoutMock = vi.mocked(getLayout);
const getLayoutDashboardsMock = vi.mocked(getLayoutDashboards);
const getLayoutTemplatesMock = vi.mocked(getLayoutTemplates);
const listLayoutsMock = vi.mocked(listLayouts);
const updateLayoutMock = vi.mocked(updateLayout);

const LAYOUT_ID = 5;

function makeTemplates(): Record<string, LayoutTemplate> {
  return {
    '2x1': {
      label: '2 Columns',
      slotCount: 2,
      columns: 2,
      rows: 1,
      slots: [
        { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
        { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
      ],
    },
  };
}

function makeLayout(overrides: Partial<Layout> = {}): Layout {
  return {
    id: LAYOUT_ID,
    name: 'My Split',
    builtinKey: null,
    readOnly: 0,
    basePresetKey: '2x1',
    dividerPercentages: { columnSizes: [60, 40], rowSizes: [100] },
    ...overrides,
  };
}

function find(wrapper: VueWrapper, testId: string) {
  return wrapper.find(`[data-testid="${testId}"]`);
}

async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

describe('LayoutEdit — In_Use_Warning (Req 7.1–7.4, 7.6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getLayoutMock.mockResolvedValue(makeLayout());
    getLayoutTemplatesMock.mockResolvedValue(makeTemplates());
    listLayoutsMock.mockResolvedValue([makeLayout()]);
    updateLayoutMock.mockImplementation(async (_id, patch) => makeLayout(patch as Partial<Layout>));
  });

  it('shows the warning with the reference count when the layout is in use (7.1)', async () => {
    getLayoutDashboardsMock.mockResolvedValue([
      { id: 1, name: 'Home' },
      { id: 2, name: 'Office' },
    ]);
    const wrapper = mount(LayoutEdit);
    await settle();

    expect(find(wrapper, 'in-use-warning').exists()).toBe(true);
    expect(find(wrapper, 'in-use-count').text()).toContain('2');
  });

  it('is collapsed by default and expands to list names in API order (7.2, 7.3)', async () => {
    const refs: LayoutDashboardRef[] = [
      { id: 9, name: 'Zeta' },
      { id: 3, name: 'Alpha' },
      { id: 7, name: 'Mu' },
    ];
    getLayoutDashboardsMock.mockResolvedValue(refs);
    const wrapper = mount(LayoutEdit);
    await settle();

    // Collapsed by default — no list yet (7.2).
    expect(find(wrapper, 'in-use-list').exists()).toBe(false);

    await find(wrapper, 'in-use-expand').trigger('click');
    await flushPromises();

    const list = find(wrapper, 'in-use-list');
    expect(list.exists()).toBe(true);
    // Names appear in the API order they were returned in (7.3).
    const items = list.findAll('li').map((li) => li.text());
    expect(items).toEqual(['Zeta', 'Alpha', 'Mu']);
  });

  it('shows no warning when the layout has zero references (7.4)', async () => {
    getLayoutDashboardsMock.mockResolvedValue([]);
    const wrapper = mount(LayoutEdit);
    await settle();

    expect(find(wrapper, 'in-use-warning').exists()).toBe(false);
    expect(find(wrapper, 'in-use-error').exists()).toBe(false);
  });

  it('shows an explicit error and no empty warning when the references fetch fails (7.6)', async () => {
    getLayoutDashboardsMock.mockRejectedValue(new ApiError(500, 'boom'));
    const wrapper = mount(LayoutEdit);
    await settle();

    // Never an empty/"unreferenced" warning — an explicit error instead (7.6).
    expect(find(wrapper, 'in-use-warning').exists()).toBe(false);
    expect(find(wrapper, 'in-use-error').exists()).toBe(true);
  });
});
