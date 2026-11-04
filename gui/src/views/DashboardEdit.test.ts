import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DashboardEdit from './DashboardEdit.vue';
import {
  getDashboard,
  updateDashboard,
  getLayoutTemplates,
  listLayouts,
  getDashboardWidgets,
  listWidgets,
  listDevices,
  type Dashboard,
  type Device,
  type Layout,
  type LayoutTemplate,
} from '../api';

/**
 * Contract-valid payload tests for Batch 4d — DashboardEdit (Task 13.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated control emits its correct value TYPE/enum and the
 * `updateDashboard(id, payload)` payload preserves the value-type/enum contract
 * the backend accepts. The assertion is about types/enums being preserved and
 * the payload staying contract-valid (backend-accepted), NOT byte-for-byte
 * identical. Reorder/regroup/sensible defaults are allowed.
 *
 * Migrated controls (Task 13.1) mirror DashboardCreate:
 *   name/layout/width/height/orientation/color-mode/border-style/border-width/
 *   border-color/background/background-transparent/refresh-interval.
 * Save button: dashboard-save.
 *
 * Note: orientation has a watcher that swaps width/height when it changes, so
 * we assert value TYPES/enums (not exact dimension values) to stay robust.
 *
 * The view loads via getDashboard(id) + getLayoutTemplates() + listWidgets() +
 * getDashboardWidgets(id) on mount and embeds an EventLog fed by useEventLog
 * (which imports listEvents). All of that plus vue-router's useRoute/useRouter
 * is mocked so the mount is lightweight and submission is observable without a
 * backend.
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: '7' } }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    getDashboard: vi.fn(),
    updateDashboard: vi.fn(),
    getLayoutTemplates: vi.fn(),
    listLayouts: vi.fn(),
    getDashboardWidgets: vi.fn(),
    listWidgets: vi.fn(),
    listDevices: vi.fn(),
    assignWidgetToSlot: vi.fn(),
    removeWidgetFromSlot: vi.fn(),
    // useEventLog imports listEvents from this module; keep it inert so
    // EventLog mounts without a backend.
    listEvents: vi.fn().mockResolvedValue([]),
  };
});

const getDashboardMock = vi.mocked(getDashboard);
const updateDashboardMock = vi.mocked(updateDashboard);
const getLayoutTemplatesMock = vi.mocked(getLayoutTemplates);
const listLayoutsMock = vi.mocked(listLayouts);
const getDashboardWidgetsMock = vi.mocked(getDashboardWidgets);
const listWidgetsMock = vi.mocked(listWidgets);
const listDevicesMock = vi.mocked(listDevices);

const DASHBOARD_ID = 7;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function makeTemplates(): Record<string, LayoutTemplate> {
  return {
    single: {
      label: 'Single',
      slotCount: 1,
      columns: 1,
      rows: 1,
      slots: [{ colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 }],
    },
    '2x1': {
      label: '2 x 1',
      slotCount: 2,
      columns: 2,
      rows: 1,
      slots: [
        { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
        { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
      ],
    },
    '2x2': {
      label: '2 x 2',
      slotCount: 4,
      columns: 2,
      rows: 2,
      slots: [
        { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
        { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
        { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
        { colStart: 2, colEnd: 3, rowStart: 2, rowEnd: 3 },
      ],
    },
  };
}

/**
 * The combined layout list the Layout_Picker binds against — built-ins first
 * (by `builtinKey`) then customs (by id), as returned by `listLayouts()`. Each
 * built-in's `basePresetKey` keys into `makeTemplates()` for slot resolution.
 */
function makeLayouts(): Layout[] {
  const dp = { columnSizes: [100], rowSizes: [100] };
  return [
    {
      id: 1,
      name: 'Single',
      builtinKey: 'single',
      readOnly: 1,
      basePresetKey: 'single',
      dividerPercentages: dp,
    },
    {
      id: 2,
      name: '2 Columns',
      builtinKey: '2x1',
      readOnly: 1,
      basePresetKey: '2x1',
      dividerPercentages: dp,
    },
    {
      id: 3,
      name: '2x2 Grid',
      builtinKey: '2x2',
      readOnly: 1,
      basePresetKey: '2x2',
      dividerPercentages: dp,
    },
  ];
}

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: DASHBOARD_ID,
    name: 'Home',
    layoutId: 1,
    orientation: 'landscape',
    boxBorderStyle: 'none',
    boxBorderWidth: 1,
    boxBorderColor: '#000000',
    boxBackground: 'transparent',
    refreshIntervalMinutes: 180,
    previewStale: false,
    ...overrides,
  };
}

function makeDevices(): Device[] {
  return [
    {
      id: 5,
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
      createdAt: '2026-01-01T00:00:00Z',
    },
  ];
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

/** Click the AppSegmented option whose accessible label/text matches `re`. */
async function selectSegmented(wrapper: VueWrapper, testId: string, re: RegExp): Promise<void> {
  const option = get(wrapper, testId)
    .findAll('[role="radio"]')
    .find((o) => re.test(o.text()) || re.test(o.attributes('aria-label') ?? ''));
  if (!option) throw new Error(`No option matching ${re} in ${testId}`);
  await option.trigger('click');
}

/** Toggle an AppSwitch (role="switch") to the desired checked state. */
async function setSwitch(wrapper: VueWrapper, testId: string, on: boolean): Promise<void> {
  const sw = get(wrapper, testId);
  const checked = sw.attributes('aria-checked') === 'true';
  if (checked !== on) {
    await sw.trigger('click');
  }
}

/** Flush the onMounted loadAll (Promise.all) chain. */
async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

/** Assert an update patch preserves the value-type/enum contract. */
function expectContractValid(patch: NonNullable<Parameters<typeof updateDashboard>[1]>): void {
  expect(typeof patch.name).toBe('string');
  expect(typeof patch.layoutId).toBe('number');
  expect(Number.isFinite(patch.layoutId)).toBe(true);
  expect(typeof patch.boxBorderWidth).toBe('number');
  expect(typeof patch.refreshIntervalMinutes).toBe('number');
  // orientation doubles as the Device_Compatibility filter.
  expect(['landscape', 'portrait', 'both']).toContain(patch.orientation);
  expect(['none', 'solid', 'dashed', 'dotted']).toContain(patch.boxBorderStyle);
  expect(patch.boxBorderColor).toMatch(HEX_RE);
  expect(patch.boxBackground === 'transparent' || HEX_RE.test(patch.boxBackground ?? '')).toBe(
    true,
  );
}

describe('DashboardEdit contract-valid payload (Batch 4d, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDashboardMock.mockResolvedValue(makeDashboard());
    getLayoutTemplatesMock.mockResolvedValue(makeTemplates());
    listLayoutsMock.mockResolvedValue(makeLayouts());
    listWidgetsMock.mockResolvedValue([]);
    getDashboardWidgetsMock.mockResolvedValue([]);
    listDevicesMock.mockResolvedValue([]);
    updateDashboardMock.mockImplementation(async (_id, patch) => ({
      ...makeDashboard(patch),
    }));
  });

  it('submits a numeric id and the migrated controls with the correct value types/enums (Req 6.5, 7.3)', async () => {
    getDashboardMock.mockResolvedValue(
      makeDashboard({ orientation: 'landscape', boxBorderStyle: 'none' }),
    );
    const wrapper = mount(DashboardEdit);
    await settle();

    await get(wrapper, 'dashboard-name').setValue('Office');
    // Switch to the '2x1' built-in layout (id 2) via the combined picker.
    await get(wrapper, 'dashboard-layout').setValue('2');
    await selectSegmented(wrapper, 'dashboard-orientation', /^portrait$/i);
    await get(wrapper, 'dashboard-border-style').setValue('solid');
    await get(wrapper, 'dashboard-border-width').setValue(2);
    await get(wrapper, 'dashboard-border-color').setValue('#abcdef');
    await get(wrapper, 'dashboard-refresh-interval').setValue(90);

    await wrapper.get('form.details-form').trigger('submit.prevent');
    await flushPromises();

    expect(updateDashboardMock).toHaveBeenCalledTimes(1);
    const [id, patch] = updateDashboardMock.mock.calls[0]!;

    // Path id arg is a number.
    expect(typeof id).toBe('number');
    expect(id).toBe(DASHBOARD_ID);

    expectContractValid(patch);
    expect(patch.name).toBe('Office');
    expect(patch.layoutId).toBe(2);
    expect(patch.orientation).toBe('portrait');
    expect(patch.boxBorderStyle).toBe('solid');
    expect(patch.boxBorderWidth).toBe(2);
    expect(patch.boxBorderColor).toBe('#abcdef');
    expect(patch.refreshIntervalMinutes).toBe(90);
  });

  it('preserves the loaded value-type/enum contract when saving without edits (Req 9.3)', async () => {
    getDashboardMock.mockResolvedValue(
      makeDashboard({
        name: 'Bedroom',
        layoutId: 3,
        orientation: 'portrait',
        boxBorderStyle: 'dotted',
        boxBorderWidth: 4,
        boxBorderColor: '#ff8800',
        boxBackground: '#00ff00',
        refreshIntervalMinutes: 30,
      }),
    );
    const wrapper = mount(DashboardEdit);
    await settle();

    await wrapper.get('form.details-form').trigger('submit.prevent');
    await flushPromises();

    expect(updateDashboardMock).toHaveBeenCalledTimes(1);
    const patch = updateDashboardMock.mock.calls[0]![1];

    expectContractValid(patch);
    expect(patch.name).toBe('Bedroom');
    expect(patch.layoutId).toBe(3);
    expect(patch.orientation).toBe('portrait');
    expect(patch.boxBorderStyle).toBe('dotted');
    expect(patch.boxBorderColor).toBe('#ff8800');
    // A hex boxBackground stays a hex string (contract-valid).
    expect(patch.boxBackground).toBe('#00ff00');
  });

  it('toggling the Transparent switch flips boxBackground between a hex and transparent (contract-valid, not byte-identical) (Req 6.5, 7.3)', async () => {
    // Start from an opaque hex background so the switch is off.
    getDashboardMock.mockResolvedValue(makeDashboard({ boxBackground: '#123456' }));
    const wrapper = mount(DashboardEdit);
    await settle();

    expect(get(wrapper, 'dashboard-background-transparent').attributes('aria-checked')).toBe(
      'false',
    );

    // Turn transparency on → sentinel.
    await setSwitch(wrapper, 'dashboard-background-transparent', true);
    await wrapper.get('form.details-form').trigger('submit.prevent');
    await flushPromises();

    let patch = updateDashboardMock.mock.calls[0]![1];
    expectContractValid(patch);
    expect(patch.boxBackground).toBe('transparent');

    // Turn transparency back off → opaque hex.
    updateDashboardMock.mockClear();
    await setSwitch(wrapper, 'dashboard-background-transparent', false);
    await wrapper.get('form.details-form').trigger('submit.prevent');
    await flushPromises();

    patch = updateDashboardMock.mock.calls[0]![1];
    expectContractValid(patch);
    expect(patch.boxBackground).toMatch(HEX_RE);
    expect(patch.boxBackground).toBe('#ffffff');
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum spaces (orientation × colorMode × borderStyle) are small and fully
  // enumerable, so we exhaust them via fast-check. Each case asserts the
  // emitted patch preserves the value TYPE/enum contract the backend accepts
  // (Property 4 — Validates: Requirements 6.5, 7.3). Dimensions are asserted as
  // numbers only, since the orientation watcher may swap width/height.
  it('Property 4: any chosen Device_Compatibility/borderStyle enum round-trips as the correct string enum', async () => {
    const orientations = [
      { value: 'landscape', re: /^landscape$/i },
      { value: 'portrait', re: /^portrait$/i },
      { value: 'both', re: /^both$/i },
    ] as const;
    const borderStyles = ['none', 'solid', 'dashed', 'dotted'] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...orientations),
        fc.constantFrom(...borderStyles),
        async (orientation, borderStyle) => {
          // Seed a different orientation so the selection changes state.
          getDashboardMock.mockResolvedValue(
            makeDashboard({
              orientation: orientation.value === 'landscape' ? 'portrait' : 'landscape',
              boxBorderStyle: borderStyle === 'none' ? 'solid' : 'none',
            }),
          );
          updateDashboardMock.mockClear();
          updateDashboardMock.mockImplementation(async (_id, patch) => ({
            ...makeDashboard(patch),
          }));

          const wrapper = mount(DashboardEdit);
          await settle();

          await selectSegmented(wrapper, 'dashboard-orientation', orientation.re);
          await get(wrapper, 'dashboard-border-style').setValue(borderStyle);

          await wrapper.get('form.details-form').trigger('submit.prevent');
          await flushPromises();

          const patch = updateDashboardMock.mock.calls[0]![1];
          expectContractValid(patch);
          expect(patch.orientation).toBe(orientation.value);
          expect(patch.boxBorderStyle).toBe(borderStyle);
          wrapper.unmount();
        },
      ),
      { numRuns: orientations.length * borderStyles.length },
    );
  }, 30000);

  it('exposes Device Compatibility with landscape/portrait/both and loads a both value', async () => {
    getDashboardMock.mockResolvedValue(makeDashboard({ orientation: 'both' }));
    const wrapper = mount(DashboardEdit);
    await settle();

    const control = get(wrapper, 'dashboard-orientation');
    expect(control.attributes('aria-label')).toBe('Device Compatibility');

    const optionLabels = control.findAll('[role="radio"]').map((o) => o.text().trim());
    expect(optionLabels).toEqual(['Landscape', 'Portrait', 'Both']);

    // The loaded 'both' value is reflected as the active option.
    const checked = control
      .findAll('[role="radio"]')
      .find((o) => o.attributes('aria-checked') === 'true');
    expect(checked?.text().trim()).toBe('Both');

    await wrapper.get('form.details-form').trigger('submit.prevent');
    await flushPromises();
    expect(updateDashboardMock.mock.calls[0]![1].orientation).toBe('both');
  });

  // Req 8.4: the refresh-interval field states it applies to scheduled devices
  // only (lazy devices ignore it).
  it('shows a hint that the refresh interval applies to scheduled devices only (Req 8.4)', async () => {
    const wrapper = mount(DashboardEdit);
    await settle();

    const hint = wrapper.find('[data-testid="dashboard-refresh-interval-hint"]');
    expect(hint.exists()).toBe(true);
    expect(hint.text()).toMatch(/scheduled devices only/i);
  });

  it('renders an info tooltip next to the Device Compatibility label', async () => {
    const wrapper = mount(DashboardEdit);
    await settle();

    const info = wrapper.find('[data-testid="dashboard-orientation-info"]');
    expect(info.exists()).toBe(true);
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    await info.trigger('focus');
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);
  });

  it('offers a preview device selector (Generic + enrolled devices), defaulting to Generic', async () => {
    listDevicesMock.mockResolvedValue(makeDevices());
    const wrapper = mount(DashboardEdit);
    await settle();

    const select = get(wrapper, 'dashboard-preview-device');
    const labels = select.findAll('option').map((o) => o.text().trim());
    expect(labels[0]).toBe('Generic Device (color 800×480)');
    expect(labels).toContain('Kitchen — 800×480 — landscape');
    // Default selection is the synthetic generic device.
    expect((select.element as HTMLSelectElement).value).toBe('generic');
  });

  it('renders the live preview for the selected device on demand (no device assignment needed)', async () => {
    listDevicesMock.mockResolvedValue(makeDevices());
    // Stub a successful preview fetch (the component prefetches to surface errors).
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(new Blob(), { status: 200 }));

    const wrapper = mount(DashboardEdit);
    await settle();

    // Pick the real device, then refresh the preview.
    await get(wrapper, 'dashboard-preview-device').setValue('5');
    await get(wrapper, 'dashboard-preview-btn').trigger('click');
    await flushPromises();

    // The <img> points at the live-preview endpoint carrying the chosen device.
    const img = wrapper.find('[data-testid="dashboard-preview"] img');
    expect(img.exists()).toBe(true);
    const src = img.attributes('src') ?? '';
    expect(src).toContain('/api/dashboards/7/preview-live.png');
    expect(src).toContain('device=5');
    // And the prefetch hit the same URL.
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/api/dashboards/7/preview-live.png?device=5'),
      expect.objectContaining({ credentials: 'include' }),
    );

    fetchSpy.mockRestore();
  });

  it('surfaces a backend preview error inline (e.g. no layout) and hides the image', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Dashboard has no layout assigned' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const wrapper = mount(DashboardEdit);
    await settle();

    await get(wrapper, 'dashboard-preview-btn').trigger('click');
    await flushPromises();

    expect(wrapper.find('.error-msg').text()).toContain('Dashboard has no layout assigned');
    expect(wrapper.find('[data-testid="dashboard-preview"] img').exists()).toBe(false);

    fetchSpy.mockRestore();
  });

  // Req 12.5: switching to a layout with fewer slots removes the now
  // out-of-range widget assignments; the backend reports them in `removedSlots`
  // and the view surfaces that to the admin.
  it('surfaces removedSlots when switching to a smaller layout (Req 12.5)', async () => {
    // Start on the 4-slot 2x2 layout (id 3) with widgets in all slots.
    getDashboardMock.mockResolvedValue(makeDashboard({ layoutId: 3 }));
    getDashboardWidgetsMock
      .mockResolvedValueOnce([
        { slotIndex: 0, widgetId: 10 },
        { slotIndex: 1, widgetId: 11 },
        { slotIndex: 2, widgetId: 12 },
        { slotIndex: 3, widgetId: 13 },
      ])
      // After the switch the backend has dropped slots 2 and 3.
      .mockResolvedValueOnce([
        { slotIndex: 0, widgetId: 10 },
        { slotIndex: 1, widgetId: 11 },
      ]);
    // The PATCH response carries the removed-slot indices.
    updateDashboardMock.mockResolvedValue({
      ...makeDashboard({ layoutId: 2 }),
      removedSlots: [2, 3],
    });

    const wrapper = mount(DashboardEdit);
    await settle();

    // Switch to the 2-slot '2x1' layout (id 2).
    await get(wrapper, 'dashboard-layout').setValue('2');
    await wrapper.get('form.details-form').trigger('submit.prevent');
    await flushPromises();
    await flushPromises();

    const [, patch] = updateDashboardMock.mock.calls[0]!;
    expect(patch.layoutId).toBe(2);

    // The removed slots are surfaced to the admin.
    const banner = wrapper.find('[data-testid="removed-slots"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain('2, 3');
  });
});
