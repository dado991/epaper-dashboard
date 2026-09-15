import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DashboardCreate from './DashboardCreate.vue';
import { createDashboard, getLayoutTemplates, type LayoutTemplate } from '../api';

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
 *   layoutTemplate       → AppSelect (dashboard-layout) → string key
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
 * `../api` (createDashboard, getLayoutTemplates) and vue-router's `useRouter`
 * are mocked so submission is observable without a real backend or router.
 * getLayoutTemplates() is called on mount; createDashboard resolves { id }.
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    createDashboard: vi.fn(),
    getLayoutTemplates: vi.fn(),
  };
});

const pushMock = vi.fn();
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
}));

const createDashboardMock = vi.mocked(createDashboard);
const getLayoutTemplatesMock = vi.mocked(getLayoutTemplates);

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function makeTemplates(): Record<string, LayoutTemplate> {
  return {
    single: { label: 'Single', slotCount: 1, columns: 1, rows: 1, slots: [] },
    '2x1': { label: '2 x 1', slotCount: 2, columns: 2, rows: 1, slots: [] },
    '2x2': { label: '2 x 2', slotCount: 4, columns: 2, rows: 2, slots: [] },
  };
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
  expect(typeof payload.layoutTemplate).toBe('string');
  expect(payload.layoutTemplate.length).toBeGreaterThan(0);
  expect(typeof payload.resolutionWidth).toBe('number');
  expect(typeof payload.resolutionHeight).toBe('number');
  expect(typeof payload.boxBorderWidth).toBe('number');
  expect(typeof payload.refreshIntervalMinutes).toBe('number');
  expect(['landscape', 'portrait']).toContain(payload.orientation);
  expect(['monochrome', 'color']).toContain(payload.colorMode);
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
    getLayoutTemplatesMock.mockResolvedValue(makeTemplates());
    createDashboardMock.mockResolvedValue({
      id: 42,
      name: 'New',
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
    });
  });

  it('submits string name/layout, numeric dimensions, and string enums for the migrated controls (Req 6.5, 7.3)', async () => {
    const wrapper = mount(DashboardCreate);
    await flushPromises();

    await get(wrapper, 'dashboard-name').setValue('Living Room');
    await get(wrapper, 'dashboard-layout').setValue('2x1');
    await get(wrapper, 'dashboard-width').setValue(1024);
    await get(wrapper, 'dashboard-height').setValue(600);
    await selectSegmented(wrapper, 'dashboard-orientation', /landscape/i);
    await selectSegmented(wrapper, 'dashboard-color-mode', /color/i);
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
    expect(payload.layoutTemplate).toBe('2x1');
    // Orientation landscape keeps width >= height (watcher may swap); assert
    // the value TYPE/enum contract, not exact dimensions.
    expect(payload.orientation).toBe('landscape');
    expect(payload.colorMode).toBe('color');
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

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum spaces (orientation × colorMode × borderStyle) are small and fully
  // enumerable, so we drive fast-check across the exhaustive set. Each case
  // asserts the emitted payload preserves the value TYPE/enum contract the
  // backend accepts (Property 4 — Validates: Requirements 6.5, 7.3).
  it('Property 4: any chosen orientation/colorMode/borderStyle enum round-trips as the correct string enum', async () => {
    const orientations = [
      { value: 'landscape', re: /landscape/i },
      { value: 'portrait', re: /portrait/i },
    ] as const;
    const colorModes = [
      { value: 'monochrome', re: /monochrome/i },
      { value: 'color', re: /color/i },
    ] as const;
    const borderStyles = ['none', 'solid', 'dashed', 'dotted'] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...orientations),
        fc.constantFrom(...colorModes),
        fc.constantFrom(...borderStyles),
        async (orientation, colorMode, borderStyle) => {
          createDashboardMock.mockClear();

          const wrapper = mount(DashboardCreate);
          await flushPromises();

          await get(wrapper, 'dashboard-name').setValue('Dash');
          await selectSegmented(wrapper, 'dashboard-orientation', orientation.re);
          await selectSegmented(wrapper, 'dashboard-color-mode', colorMode.re);
          await get(wrapper, 'dashboard-border-style').setValue(borderStyle);

          await wrapper.get('form').trigger('submit.prevent');
          await flushPromises();

          const payload = createDashboardMock.mock.calls[0]![0];
          expectContractValid(payload);
          expect(payload.orientation).toBe(orientation.value);
          expect(payload.colorMode).toBe(colorMode.value);
          expect(payload.boxBorderStyle).toBe(borderStyle);
          wrapper.unmount();
        },
      ),
      { numRuns: orientations.length * colorModes.length * borderStyles.length },
    );
  }, 30000);
});
