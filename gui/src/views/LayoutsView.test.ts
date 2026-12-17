import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import LayoutsView from './LayoutsView.vue';
import {
  listLayouts,
  getLayoutTemplates,
  getLayoutDashboards,
  deleteLayout,
  ApiError,
  type Layout,
  type LayoutTemplate,
} from '../api';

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
    getLayoutTemplates: vi.fn(),
    getLayoutDashboards: vi.fn(),
    deleteLayout: vi.fn(),
  };
});

vi.mock('../composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true) }),
}));

const listLayoutsMock = vi.mocked(listLayouts);
const getLayoutTemplatesMock = vi.mocked(getLayoutTemplates);
const getLayoutDashboardsMock = vi.mocked(getLayoutDashboards);
const deleteLayoutMock = vi.mocked(deleteLayout);

const dp = { columnSizes: [100], rowSizes: [100] };

/** A minimal template registry covering the keys used in these tests. */
function templateFor(columns: number, rows: number, label: string): LayoutTemplate {
  const slots = [] as LayoutTemplate['slots'];
  for (let r = 1; r <= rows; r++)
    for (let c = 1; c <= columns; c++)
      slots.push({ colStart: c, colEnd: c + 1, rowStart: r, rowEnd: r + 1 });
  return { label, slotCount: columns * rows, columns, rows, slots };
}

const TEMPLATES: Record<string, LayoutTemplate> = {
  single: templateFor(1, 1, 'Single'),
  '2x1': templateFor(2, 1, '2 Columns'),
};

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
    getLayoutTemplatesMock.mockResolvedValue(TEMPLATES);
  });

  it('lists custom layouts before built-ins in the table', async () => {
    listLayoutsMock.mockResolvedValue([builtin(1, 'single', 'Single'), custom(10, 'Mine')]);
    getLayoutDashboardsMock.mockResolvedValue([]);
    const wrapper = mount(LayoutsView);
    await settle();

    // All layouts render as rows in a single table.
    expect(find(wrapper, 'layouts-table').exists()).toBe(true);
    // Custom rows come first, then built-ins, in document order.
    const rows = wrapper.findAll('tbody tr');
    expect(rows[0]!.attributes('data-testid')).toBe('layout-row-10');
    expect(rows[1]!.attributes('data-testid')).toBe('layout-row-1');
    // Built-ins are read-only (no row actions); customs expose Edit + Delete.
    expect(find(wrapper, 'layout-duplicate-1').exists()).toBe(false);
    expect(find(wrapper, 'layout-edit-10').exists()).toBe(true);
    expect(find(wrapper, 'layout-delete-10').exists()).toBe(true);
    // The "New Layout" action is present at the top of the page.
    expect(find(wrapper, 'create-layout-btn').exists()).toBe(true);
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
    // The disabled button explains why; the enabled one has no tooltip.
    expect(find(wrapper, 'layout-delete-10').attributes('title')).toMatch(/in use by 1 dashboard/i);
    expect(find(wrapper, 'layout-delete-11').attributes('title')).toBeFalsy();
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
