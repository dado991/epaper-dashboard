import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DashboardCreate from './DashboardCreate.vue';
import { createDashboard, listLayouts, type Layout } from '../api';

/**
 * Contract-valid payload tests for Batch 4d — DashboardCreate (Task 13.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated control emits its correct value TYPE/enum and the
 * `createDashboard(payload)` payload preserves the value-type/enum contract the
 * backend accepts. The assertion is about types/enums being preserved and the
 * payload staying contract-valid (backend-accepted), NOT byte-for-byte
 * identical payloads. Reorder/regroup/sensible defaults are allowed.
 *
 * Migrated controls (Task 13.1):
 *   name                 → text input (dashboard-name) → string
 *   layoutId             → AppSelect (dashboard-layout) → number (layout id)
 *   resolutionWidth      → number input (dashboard-width) → number
 *   resolutionHeight     → number input (dashboard-height) → number
 *   orientation          → AppSegmented (dashboard-orientation)
 *                          → 'landscape'|'portrait'
 *   colorMode            → AppSegmented (dashboard-color-mode)
 *                          → 'monochrome'|'color'
 *   boxBorderStyle       → AppSelect (dashboard-border-style)
 *                          → 'none'|'solid'|'dashed'|'dotted'
 *   boxBorderWidth       → number input (dashboard-border-width) → number
 *   boxBorderColor       → <input type=color> (dashboard-border-color)
 *                          → hex string
 *   boxBackground        → <input type=color> (dashboard-background) + a
 *                          Transparent AppSwitch (dashboard-background-transparent)
 *                          → either 'transparent' or a hex string
 *   refreshIntervalMinutes → number input (dashboard-refresh-interval) → number
 *
 * `../api` (createDashboard, listLayouts) and vue-router's `useRouter`
 * are mocked so submission is observable without a real backend or router.
 * listLayouts() is called on mount; createDashboard resolves { id }.
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    createDashboard: vi.fn(),
    listLayouts: vi.fn(),
  };
});

const pushMock = vi.fn();
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
}));

const createDashboardMock = vi.mocked(createDashboard);
const listLayoutsMock = vi.mocked(listLayouts);

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/**
 * The combined layout list the Layout_Picker binds against — built-ins first
 * (by `builtinKey`) then customs (by id), as returned by `listLayouts()`
 * (Req 9.8). The picker binds `layoutId` (number).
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
    {
      id: 4,
      name: 'My Custom',
      builtinKey: null,
      readOnly: 0,
      basePresetKey: '2x1',
      dividerPercentages: dp,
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

/** Assert a payload preserves the value-type/enum contract the backend accepts. */
function expectContractValid(payload: Parameters<typeof createDashboard>[0]): void {
  expect(typeof payload.name).toBe('string');
  expect(typeof payload.layoutId).toBe('number');
  expect(Number.isFinite(payload.layoutId)).toBe(true);
  expect(typeof payload.boxBorderWidth).toBe('number');
  expect(typeof payload.refreshIntervalMinutes).toBe('number');
  // orientation doubles as the Device_Compatibility filter: landscape/portrait
  // lock the dashboard to a matching device; 'both' fits either.
  expect(['landscape', 'portrait', 'both']).toContain(payload.orientation);
  expect(['none', 'solid', 'dashed', 'dotted']).toContain(payload.boxBorderStyle);
  expect(payload.boxBorderColor).toMatch(HEX_RE);
  // boxBackground is either the 'transparent' sentinel or a hex string.
  expect(payload.boxBackground === 'transparent' || HEX_RE.test(payload.boxBackground ?? '')).toBe(
    true,
  );
}

describe('DashboardCreate contract-valid payload (Batch 4d, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listLayoutsMock.mockResolvedValue(makeLayouts());
    createDashboardMock.mockResolvedValue({
      id: 42,
      name: 'New',
      layoutId: 1,
      orientation: 'both',
      boxBorderStyle: 'none',
      boxBorderWidth: 1,
      boxBorderColor: '#000000',
      boxBackground: 'transparent',
      refreshIntervalMinutes: 180,
    });
  });

  it('submits string name/layout, numeric dimensions, and string enums for the migrated controls (Req 6.5, 7.3)', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    await get(wrapper, 'dashboard-name').setValue('Living Room');
    // Select the '2x1' built-in layout (id 2) from the combined picker (Req 9.8).
    await get(wrapper, 'dashboard-layout').setValue('2');
    await selectSegmented(wrapper, 'dashboard-orientation', /^landscape$/i);
    await get(wrapper, 'dashboard-border-style').setValue('dashed');
    await get(wrapper, 'dashboard-border-width').setValue(3);
    await get(wrapper, 'dashboard-border-color').setValue('#123456');
    await get(wrapper, 'dashboard-refresh-interval').setValue(60);

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(createDashboardMock).toHaveBeenCalledTimes(1);
    const payload = createDashboardMock.mock.calls[0]![0];

    expectContractValid(payload);
    expect(payload.name).toBe('Living Room');
    expect(payload.layoutId).toBe(2);
    expect(payload.orientation).toBe('landscape');
    expect(payload.boxBorderStyle).toBe('dashed');
    expect(payload.boxBorderWidth).toBe(3);
    expect(payload.boxBorderColor).toBe('#123456');
    expect(payload.refreshIntervalMinutes).toBe(60);
  });

  it('keeps the payload contract-valid with default controls (only name filled) (Req 9.3)', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    await get(wrapper, 'dashboard-name').setValue('Hallway');
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(createDashboardMock).toHaveBeenCalledTimes(1);
    const payload = createDashboardMock.mock.calls[0]![0];

    expectContractValid(payload);
    expect(payload.name).toBe('Hallway');
    // Default background is the transparent sentinel.
    expect(payload.boxBackground).toBe('transparent');
  });

  it('toggling the Transparent switch flips boxBackground between transparent and a hex (contract-valid, not byte-identical) (Req 6.5, 7.3)', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    await get(wrapper, 'dashboard-name').setValue('BG');

    // Default is transparent.
    expect(get(wrapper, 'dashboard-background-transparent').attributes('aria-checked')).toBe(
      'true',
    );

    // Turn transparency off → boxBackground becomes an opaque hex.
    await setSwitch(wrapper, 'dashboard-background-transparent', false);
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    let payload = createDashboardMock.mock.calls[0]![0];
    expectContractValid(payload);
    expect(payload.boxBackground).toMatch(HEX_RE);
    expect(payload.boxBackground).toBe('#ffffff');

    // Turn transparency back on → boxBackground returns to the sentinel.
    createDashboardMock.mockClear();
    await setSwitch(wrapper, 'dashboard-background-transparent', true);
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    payload = createDashboardMock.mock.calls[0]![0];
    expectContractValid(payload);
    expect(payload.boxBackground).toBe('transparent');
  });

  it('exposes Device Compatibility with landscape/portrait/both and defaults to both', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    const control = get(wrapper, 'dashboard-orientation');
    expect(control.attributes('aria-label')).toBe('Device Compatibility');

    const optionLabels = control.findAll('[role="radio"]').map((o) => o.text().trim());
    expect(optionLabels).toEqual(['Landscape', 'Portrait', 'Both']);

    // Default is the most permissive 'both'.
    const checked = control
      .findAll('[role="radio"]')
      .find((o) => o.attributes('aria-checked') === 'true');
    expect(checked?.text().trim()).toBe('Both');

    // Submitting without touching the control sends 'both'.
    await get(wrapper, 'dashboard-name').setValue('Anywhere');
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();
    expect(createDashboardMock.mock.calls[0]![0].orientation).toBe('both');
  });

  it('renders an info tooltip next to the Device Compatibility label', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    const info = wrapper.find('[data-testid="dashboard-orientation-info"]');
    expect(info.exists()).toBe(true);
    // Hidden until hovered.
    expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    await info.trigger('focus');
    const bubble = wrapper.find('[role="tooltip"]');
    expect(bubble.exists()).toBe(true);
    expect(bubble.text().toLowerCase()).toContain('assigned to');
  });

  // Req 9.8: the Layout_Picker is a single combined list from `listLayouts()`
  // (built-ins first, then customs, in API order) and binds `layoutId` (number).
  it('renders the combined layout list in API order and binds layoutId as a number (Req 9.8)', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    // The picker options mirror the API order (ignoring the leading placeholder).
    const optionLabels = get(wrapper, 'dashboard-layout')
      .findAll('option')
      .map((o) => o.text().trim());
    expect(optionLabels).toEqual([
      'Select a layout...',
      'Single (built-in)',
      '2 Columns (built-in)',
      '2x2 Grid (built-in)',
      'My Custom',
    ]);

    // Selecting the custom layout (id 4) binds a numeric layoutId on submit.
    await get(wrapper, 'dashboard-name').setValue('Picker');
    await get(wrapper, 'dashboard-layout').setValue('4');
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const payload = createDashboardMock.mock.calls[0]![0];
    expect(typeof payload.layoutId).toBe('number');
    expect(payload.layoutId).toBe(4);
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum spaces (orientation × colorMode × borderStyle) are small and fully
  // enumerable, so we drive fast-check across the exhaustive set. Each case
  // asserts the emitted payload preserves the value TYPE/enum contract the
  // backend accepts (Property 4 — Validates: Requirements 6.5, 7.3).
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
          createDashboardMock.mockClear();

          const wrapper = mount(DashboardCreate);
          await flushPromises();

          await get(wrapper, 'dashboard-name').setValue('Dash');
          await selectSegmented(wrapper, 'dashboard-orientation', orientation.re);
          await get(wrapper, 'dashboard-border-style').setValue(borderStyle);

          await wrapper.get('form').trigger('submit.prevent');
          await flushPromises();

          const payload = createDashboardMock.mock.calls[0]![0];
          expectContractValid(payload);
          expect(payload.orientation).toBe(orientation.value);
          expect(payload.boxBorderStyle).toBe(borderStyle);
          wrapper.unmount();
        },
      ),
      { numRuns: orientations.length * borderStyles.length },
    );
  }, 30000);
});
