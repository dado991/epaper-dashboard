import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DashboardEdit from './DashboardEdit.vue';
import {
  getDashboard,
  updateDashboard,
  getLayoutTemplates,
  getDashboardWidgets,
  listWidgets,
  type Dashboard,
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
    getDashboardWidgets: vi.fn(),
    listWidgets: vi.fn(),
    refreshDashboard: vi.fn(),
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
const getDashboardWidgetsMock = vi.mocked(getDashboardWidgets);
const listWidgetsMock = vi.mocked(listWidgets);

const DASHBOARD_ID = 7;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function makeTemplates(): Record<string, LayoutTemplate> {
  return {
    single: { label: 'Single', slotCount: 1, columns: 1, rows: 1, slots: [] },
    '2x1': { label: '2 x 1', slotCount: 2, columns: 2, rows: 1, slots: [] },
    '2x2': { label: '2 x 2', slotCount: 4, columns: 2, rows: 2, slots: [] },
  };
}

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: DASHBOARD_ID,
    name: 'Home',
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
    ...overrides,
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

/** Flush the onMounted loadAll (Promise.all) chain. */
async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

/** Assert an update patch preserves the value-type/enum contract. */
function expectContractValid(patch: NonNullable<Parameters<typeof updateDashboard>[1]>): void {
  expect(typeof patch.name).toBe('string');
  expect(typeof patch.layoutTemplate).toBe('string');
  expect((patch.layoutTemplate ?? '').length).toBeGreaterThan(0);
  expect(typeof patch.resolutionWidth).toBe('number');
  expect(typeof patch.resolutionHeight).toBe('number');
  expect(typeof patch.boxBorderWidth).toBe('number');
  expect(typeof patch.refreshIntervalMinutes).toBe('number');
  expect(['landscape', 'portrait']).toContain(patch.orientation);
  expect(['monochrome', 'color']).toContain(patch.colorMode);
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
    listWidgetsMock.mockResolvedValue([]);
    getDashboardWidgetsMock.mockResolvedValue([]);
    updateDashboardMock.mockImplementation(async (_id, patch) => ({
      ...makeDashboard(patch),
    }));
  });

  it('submits a numeric id and the migrated controls with the correct value types/enums (Req 6.5, 7.3)', async () => {
    getDashboardMock.mockResolvedValue(
      makeDashboard({ orientation: 'landscape', colorMode: 'monochrome', boxBorderStyle: 'none' }),
    );
    const wrapper = mount(DashboardEdit);
    await settle();

    await get(wrapper, 'dashboard-name').setValue('Office');
    await get(wrapper, 'dashboard-layout').setValue('2x1');
    await get(wrapper, 'dashboard-width').setValue(1024);
    await get(wrapper, 'dashboard-height').setValue(600);
    await selectSegmented(wrapper, 'dashboard-orientation', /portrait/i);
    await selectSegmented(wrapper, 'dashboard-color-mode', /color/i);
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
    expect(patch.layoutTemplate).toBe('2x1');
    expect(patch.orientation).toBe('portrait');
    expect(patch.colorMode).toBe('color');
    expect(patch.boxBorderStyle).toBe('solid');
    expect(patch.boxBorderWidth).toBe(2);
    expect(patch.boxBorderColor).toBe('#abcdef');
    expect(patch.refreshIntervalMinutes).toBe(90);
  });

  it('preserves the loaded value-type/enum contract when saving without edits (Req 9.3)', async () => {
    getDashboardMock.mockResolvedValue(
      makeDashboard({
        name: 'Bedroom',
        layoutTemplate: '2x2',
        resolutionWidth: 480,
        resolutionHeight: 800,
        orientation: 'portrait',
        colorMode: 'color',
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
    expect(patch.layoutTemplate).toBe('2x2');
    expect(patch.orientation).toBe('portrait');
    expect(patch.colorMode).toBe('color');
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
          // Seed opposite enum values so each selection changes state.
          getDashboardMock.mockResolvedValue(
            makeDashboard({
              orientation: orientation.value === 'landscape' ? 'portrait' : 'landscape',
              colorMode: colorMode.value === 'monochrome' ? 'color' : 'monochrome',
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
          await selectSegmented(wrapper, 'dashboard-color-mode', colorMode.re);
          await get(wrapper, 'dashboard-border-style').setValue(borderStyle);

          await wrapper.get('form.details-form').trigger('submit.prevent');
          await flushPromises();

          const patch = updateDashboardMock.mock.calls[0]![1];
          expectContractValid(patch);
          expect(patch.orientation).toBe(orientation.value);
          expect(patch.colorMode).toBe(colorMode.value);
          expect(patch.boxBorderStyle).toBe(borderStyle);
          wrapper.unmount();
        },
      ),
      { numRuns: orientations.length * colorModes.length * borderStyles.length },
    );
  }, 30000);
});
