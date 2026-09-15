import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DeviceEdit from './DeviceEdit.vue';
import {
  getDevice,
  updateDevice,
  listDashboards,
  assignDashboardToDevice,
  type Device,
  type Dashboard,
} from '../api';

/**
 * Contract-valid payload tests for Batch 4b — DeviceEdit (Task 9.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated control emits its correct value TYPE/enum and the
 * `updateDevice(id, payload)` payload preserves the value-type/enum contract
 * the backend accepts. The assertion is about types/enums being preserved, NOT
 * byte-for-byte identical payloads.
 *
 * Migrated controls (Task 9.1):
 *   name             → text input (device-name) → string
 *   resolutionWidth  → number input (device-width, in the collapsible
 *                      "Hardware Settings" section) → number
 *   resolutionHeight → number input (device-height, same section) → number
 *   orientation      → AppSegmented (device-orientation) → 'landscape'|'portrait'
 *   colorMode        → AppSegmented (device-color-mode) → 'monochrome'|'color'
 * Dashboard assignment → AppSelect (assign-dashboard-select) calling
 *   assignDashboardToDevice(id, number) — the id arg is asserted to be a number.
 *
 * The view loads via getDevice(id) on mount and embeds an EventLog fed by
 * useEventLog (which imports listEvents from ../api). It also uses
 * useConfirmDialog and vue-router (useRoute/useRouter). All of these are mocked
 * so the mount is lightweight and submission is observable without a backend.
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
    getDevice: vi.fn(),
    updateDevice: vi.fn(),
    regenerateDeviceToken: vi.fn(),
    listDashboards: vi.fn(),
    assignDashboardToDevice: vi.fn(),
    resolveImageBaseUrl: vi.fn().mockResolvedValue('http://lan.local:8081'),
    // useEventLog imports listEvents from this module; keep it inert.
    listEvents: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('../composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(false) }),
}));

const getDeviceMock = vi.mocked(getDevice);
const updateDeviceMock = vi.mocked(updateDevice);
const listDashboardsMock = vi.mocked(listDashboards);
const assignDashboardToDeviceMock = vi.mocked(assignDashboardToDevice);

const DEVICE_ID = 7;

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: DEVICE_ID,
    name: 'Kitchen',
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
    colorMode: 'monochrome',
    activeDashboardId: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: 1,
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

/** Click the AppSegmented option whose accessible label matches `re`. */
async function selectSegmented(wrapper: VueWrapper, testId: string, re: RegExp): Promise<void> {
  const option = get(wrapper, testId)
    .findAll('[role="radio"]')
    .find((o) => re.test(o.text()) || re.test(o.attributes('aria-label') ?? ''));
  if (!option) throw new Error(`No option matching ${re} in ${testId}`);
  await option.trigger('click');
}

/** Expand the collapsible "Hardware Settings" section so width/height render. */
async function expandHardware(wrapper: VueWrapper): Promise<void> {
  const toggle = wrapper
    .findAll('button.section-toggle')
    .find((b) => /hardware settings/i.test(b.text()));
  if (!toggle) throw new Error('Hardware Settings toggle not found');
  await toggle.trigger('click');
}

/** Flush the onMounted getDevice + listDashboards chain. */
async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

describe('DeviceEdit contract-valid payload (Batch 4b, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDeviceMock.mockResolvedValue(makeDevice());
    listDashboardsMock.mockResolvedValue([]);
    updateDeviceMock.mockImplementation(async (_id, patch) => makeDevice(patch));
    assignDashboardToDeviceMock.mockResolvedValue({
      success: true,
      deviceId: DEVICE_ID,
      dashboardId: 1,
    });
  });

  it('submits a string name, numeric resolutions, and string enums for orientation/colorMode (Req 6.5, 7.3)', async () => {
    getDeviceMock.mockResolvedValue(
      makeDevice({ orientation: 'landscape', colorMode: 'monochrome' }),
    );
    const wrapper = mount(DeviceEdit);
    await settle();

    await get(wrapper, 'device-name').setValue('Living Room');
    await expandHardware(wrapper);
    await get(wrapper, 'device-width').setValue(1024);
    await get(wrapper, 'device-height').setValue(600);
    await selectSegmented(wrapper, 'device-orientation', /portrait/i);
    await selectSegmented(wrapper, 'device-color-mode', /color/i);

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(updateDeviceMock).toHaveBeenCalledTimes(1);
    const [id, patch] = updateDeviceMock.mock.calls[0]!;

    // Device id path arg is a number.
    expect(typeof id).toBe('number');
    expect(id).toBe(DEVICE_ID);

    // Name is a string.
    expect(typeof patch.name).toBe('string');
    expect(patch.name).toBe('Living Room');

    // Resolutions are numbers (v-model.number).
    expect(typeof patch.resolutionWidth).toBe('number');
    expect(typeof patch.resolutionHeight).toBe('number');
    expect(patch.resolutionWidth).toBe(1024);
    expect(patch.resolutionHeight).toBe(600);

    // Enums are strings drawn from the backend-accepted union.
    expect(typeof patch.orientation).toBe('string');
    expect(['landscape', 'portrait']).toContain(patch.orientation);
    expect(patch.orientation).toBe('portrait');
    expect(typeof patch.colorMode).toBe('string');
    expect(['monochrome', 'color']).toContain(patch.colorMode);
    expect(patch.colorMode).toBe('color');
  });

  it('preserves the loaded value-type/enum contract when saving without edits (Req 9.3)', async () => {
    getDeviceMock.mockResolvedValue(
      makeDevice({
        name: 'Bedroom',
        resolutionWidth: 480,
        resolutionHeight: 800,
        orientation: 'portrait',
        colorMode: 'color',
      }),
    );
    const wrapper = mount(DeviceEdit);
    await settle();

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(updateDeviceMock).toHaveBeenCalledTimes(1);
    const patch = updateDeviceMock.mock.calls[0]![1];

    // Contract-valid: types/enums preserved from the loaded device.
    expect(typeof patch.name).toBe('string');
    expect(typeof patch.resolutionWidth).toBe('number');
    expect(typeof patch.resolutionHeight).toBe('number');
    expect(patch.resolutionWidth).toBe(480);
    expect(patch.resolutionHeight).toBe(800);
    expect(['landscape', 'portrait']).toContain(patch.orientation);
    expect(['monochrome', 'color']).toContain(patch.colorMode);
    expect(patch.orientation).toBe('portrait');
    expect(patch.colorMode).toBe('color');
  });

  it('dashboard assignment (AppSelect) calls assignDashboardToDevice with a numeric dashboard id (Req 7.3)', async () => {
    getDeviceMock.mockResolvedValue(makeDevice({ activeDashboardId: null }));
    listDashboardsMock.mockResolvedValue([
      makeDashboard({ id: 3, name: 'Home' }),
      makeDashboard({ id: 5, name: 'Office' }),
    ]);
    const wrapper = mount(DeviceEdit);
    await settle();

    // AppSelect renders a native <select>; native values are strings, so the
    // control maps the raw string back to the typed (number) option value.
    const select = get(wrapper, 'assign-dashboard-select');
    await select.setValue('5');
    await flushPromises();

    await get(wrapper, 'assign-dashboard-btn').trigger('click');
    await flushPromises();

    expect(assignDashboardToDeviceMock).toHaveBeenCalledTimes(1);
    const [deviceId, dashboardId] = assignDashboardToDeviceMock.mock.calls[0]!;
    expect(typeof deviceId).toBe('number');
    expect(deviceId).toBe(DEVICE_ID);
    expect(typeof dashboardId).toBe('number');
    expect(dashboardId).toBe(5);
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum input space (orientation × colorMode) is small and fully enumerable,
  // so we drive fast-check across the exhaustive set rather than mounting the
  // whole view hundreds of times. Each case asserts the emitted patch preserves
  // the value TYPE/enum contract the backend accepts (Property 4 — Validates:
  // Requirements 6.5, 7.3).
  it('Property 4: any chosen orientation/colorMode enum round-trips as the correct string enum', async () => {
    const orientations = [
      { value: 'landscape', re: /landscape/i },
      { value: 'portrait', re: /portrait/i },
    ] as const;
    const colorModes = [
      { value: 'monochrome', re: /monochrome/i },
      { value: 'color', re: /color/i },
    ] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...orientations),
        fc.constantFrom(...colorModes),
        async (orientation, colorMode) => {
          // Seed opposite values so every selection changes state.
          getDeviceMock.mockResolvedValue(
            makeDevice({
              orientation: orientation.value === 'landscape' ? 'portrait' : 'landscape',
              colorMode: colorMode.value === 'monochrome' ? 'color' : 'monochrome',
            }),
          );
          updateDeviceMock.mockClear();
          updateDeviceMock.mockImplementation(async (_id, patch) => makeDevice(patch));

          const wrapper = mount(DeviceEdit);
          await settle();

          // Orientation/color-mode segmented controls live inside the
          // collapsible Hardware Settings section, collapsed by default.
          await expandHardware(wrapper);
          await selectSegmented(wrapper, 'device-orientation', orientation.re);
          await selectSegmented(wrapper, 'device-color-mode', colorMode.re);

          await wrapper.get('form').trigger('submit.prevent');
          await flushPromises();

          const patch = updateDeviceMock.mock.calls[0]![1];
          expect(patch.orientation).toBe(orientation.value);
          expect(patch.colorMode).toBe(colorMode.value);
          // Contract: emitted enums are strings from the backend union.
          expect(['landscape', 'portrait']).toContain(patch.orientation);
          expect(['monochrome', 'color']).toContain(patch.colorMode);
          expect(typeof patch.resolutionWidth).toBe('number');
          expect(typeof patch.resolutionHeight).toBe('number');
          wrapper.unmount();
        },
      ),
      // Only four distinct enum combinations exist; exhaust them.
      { numRuns: orientations.length * colorModes.length },
    );
  }, 20000);
});
