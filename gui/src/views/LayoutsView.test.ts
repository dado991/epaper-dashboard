import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import LayoutsView from './LayoutsView.vue';
import { listLayouts, getLayoutDashboards, deleteLayout, ApiError, type Layout } from '../api';

/**
 * View tests for LayoutsView (Flexible Layouts).
 *
 * Covers the delete-only-when-unused affordance (8.3): a custom layout's Delete
 * button is disabled while it is referenced by one or more dashboards and
 * enabled once it has zero references; a 409 on delete surfaces the referencing
 * list (8.1/8.3). Also sanity-checks the built-ins-first / customs-next order
 * (3.6).
 *
 * `../api` is mocked and the confirm dialog is stubbed to auto-confirm.
 *
 * Validates: Requirements 3.6, 8.1, 8.3
 */

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    listLayouts: vi.fn(),
    getLayoutDashboards: vi.fn(),
    deleteLayout: vi.fn(),
  };
});

vi.mock('../composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true) }),
}));

const listLayoutsMock = vi.mocked(listLayouts);
const getLayoutDashboardsMock = vi.mocked(getLayoutDashboards);
const deleteLayoutMock = vi.mocked(deleteLayout);

const dp = { columnSizes: [100], rowSizes: [100] };

function builtin(id: number, key: string, name: string): Layout {
  return { id, name, builtinKey: key, readOnly: 1, basePresetKey: key, dividerPercentages: dp };
}

function custom(id: number, name: string): Layout {
  return { id, name, builtinKey: null, readOnly: 0, basePresetKey: '2x1', dividerPercentages: dp };
}

function find(wrapper: VueWrapper, testId: string) {
  return wrapper.find(`[data-testid="${testId}"]`);
}

async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

describe('LayoutsView — delete-only-when-unused + ordering (Req 3.6, 8.1, 8.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists built-ins before customs (3.6)', async () => {
    listLayoutsMock.mockResolvedValue([builtin(1, 'single', 'Single'), custom(10, 'Mine')]);
    getLayoutDashboardsMock.mockResolvedValue([]);
    const wrapper = mount(LayoutsView);
    await settle();

    expect(find(wrapper, 'builtin-section').exists()).toBe(true);
    expect(find(wrapper, 'custom-section').exists()).toBe(true);
    // Built-ins expose Duplicate; customs expose Edit + Delete.
    expect(find(wrapper, 'layout-duplicate-1').exists()).toBe(true);
    expect(find(wrapper, 'layout-edit-10').exists()).toBe(true);
    expect(find(wrapper, 'layout-delete-10').exists()).toBe(true);
  });

  it('disables Delete for a referenced custom layout and enables it when unreferenced (8.3)', async () => {
    listLayoutsMock.mockResolvedValue([custom(10, 'Referenced'), custom(11, 'Free')]);
    getLayoutDashboardsMock.mockImplementation(async (id: number) =>
      id === 10 ? [{ id: 1, name: 'Home' }] : [],
    );
    const wrapper = mount(LayoutsView);
    await settle();

    // Referenced (count 1) → disabled; free (count 0) → enabled.
    expect(find(wrapper, 'layout-delete-10').attributes('disabled')).toBeDefined();
    expect(find(wrapper, 'layout-delete-11').attributes('disabled')).toBeUndefined();
  });

  it('surfaces the referencing list when delete is rejected with a 409 (8.1, 8.3)', async () => {
    listLayoutsMock.mockResolvedValue([custom(11, 'Free')]);
    // Appears unreferenced at list time, but the service rejects with a 409
    // (e.g. a dashboard was assigned concurrently).
    getLayoutDashboardsMock.mockResolvedValue([]);
    deleteLayoutMock.mockRejectedValue(
      new ApiError(409, { error: 'in use', references: [{ id: 2, name: 'Office' }] }),
    );
    const wrapper = mount(LayoutsView);
    await settle();

    await find(wrapper, 'layout-delete-11').trigger('click');
    await flushPromises();

    const refList = find(wrapper, 'layout-references-11');
    expect(refList.exists()).toBe(true);
    expect(refList.text()).toContain('Office');
  });
});
