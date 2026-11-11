import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DeviceEdit from './DeviceEdit.vue';
import {
  getDevice,
  updateDevice,
  listDashboards,
  listLayouts,
  listDevicePages,
  setPageDefault,
  type Device,
  type Dashboard,
  type Layout,
  type DevicePage,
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
 * Default dashboard assignment → AppSelect (assign-dashboard-select) calling
 *   setPageDefault(deviceId, 0, number) — the page-0 default is the per-device
 *   default dashboard in the Phase 2 page model; the dashboard-id arg is
 *   asserted to be a number.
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
    listLayouts: vi.fn(),
    listDevicePages: vi.fn(),
    setPageDefault: vi.fn(),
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
const listLayoutsMock = vi.mocked(listLayouts);
const listDevicePagesMock = vi.mocked(listDevicePages);
const setPageDefaultMock = vi.mocked(setPageDefault);

const DEVICE_ID = 7;

function makePage(overrides: Partial<DevicePage> = {}): DevicePage {
  return {
    id: 1,
    deviceId: DEVICE_ID,
    pageOrder: 0,
    defaultDashboardId: 1,
    schedules: [],
    ...overrides,
  };
}

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: DEVICE_ID,
    name: 'Kitchen',
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    conversionThreshold: 128,
    imageFormat: 'png',
    jpegQuality: 80,
    screenType: null,
    renderMode: 'lazy',
    minRenderIntervalSeconds: 300,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeLayout(overrides: Partial<Layout> = {}): Layout {
  return {
    id: 1,
    name: 'Single',
    builtinKey: 'single',
    readOnly: 1,
    basePresetKey: 'single',
    dividerPercentages: { columnSizes: [100], rowSizes: [100] },
    ...overrides,
  };
}

function makeDashboard(overrides: Partial<Dashboard> = {}): Dashboard {
  return {
    id: 1,
    name: 'Home',
    layoutId: 1,
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
    colorMode: 'monochrome',
    boxBorderStyle: 'none',
    boxBorderWidth: 1,
    boxBorderColor: '#000000',
    boxBackground: 'transparent',
    refreshIntervalMinutes: 180,
    previewStale: false,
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
    listLayoutsMock.mockResolvedValue([makeLayout()]);
    listDevicePagesMock.mockResolvedValue([]);
    updateDeviceMock.mockImplementation(async (_id, patch) => makeDevice(patch));
    setPageDefaultMock.mockImplementation(async (_deviceId, pageOrder, dashboardId) =>
      makePage({ pageOrder, defaultDashboardId: dashboardId }),
    );
  });

  it('submits a string name, numeric resolutions, and string enums for orientation + profile (Req 6.5, 7.3)', async () => {
    getDeviceMock.mockResolvedValue(makeDevice({ orientation: 'landscape' }));
    const wrapper = mount(DeviceEdit);
    await settle();

    await get(wrapper, 'device-name').setValue('Living Room');
    await expandHardware(wrapper);
    await get(wrapper, 'device-width').setValue(1024);
    await get(wrapper, 'device-height').setValue(600);
    await selectSegmented(wrapper, 'device-orientation', /portrait/i);
    await get(wrapper, 'device-color-model').setValue('full-color');
    await get(wrapper, 'device-image-format').setValue('jpeg');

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

    // Enums are strings drawn from the backend-accepted unions.
    expect(typeof patch.orientation).toBe('string');
    expect(['landscape', 'portrait']).toContain(patch.orientation);
    expect(patch.orientation).toBe('portrait');
    expect(typeof patch.colorModel).toBe('string');
    expect(patch.colorModel).toBe('full-color');
    expect(typeof patch.imageFormat).toBe('string');
    expect(patch.imageFormat).toBe('jpeg');
    expect(typeof patch.conversionThreshold).toBe('number');
  });

  it('preserves the loaded value-type/enum contract when saving without edits (Req 9.3)', async () => {
    getDeviceMock.mockResolvedValue(
      makeDevice({
        name: 'Bedroom',
        resolutionWidth: 480,
        resolutionHeight: 800,
        orientation: 'portrait',
        colorModel: 'gray-16',
        conversionAlgorithm: 'dither16',
        conversionThreshold: 96,
        imageFormat: 'jpeg',
        jpegQuality: 55,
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
    expect(patch.orientation).toBe('portrait');
    expect(patch.colorModel).toBe('gray-16');
    expect(patch.conversionAlgorithm).toBe('dither16');
    expect(patch.conversionThreshold).toBe(96);
    expect(patch.imageFormat).toBe('jpeg');
    expect(patch.jpegQuality).toBe(55);
  });

  it('default dashboard assignment (AppSelect) calls setPageDefault(deviceId, 0, numericDashboardId) (Req 7.3)', async () => {
    getDeviceMock.mockResolvedValue(makeDevice());
    listDevicePagesMock.mockResolvedValue([]);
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

    // The per-device default dashboard is page 0's default (Phase 2).
    expect(setPageDefaultMock).toHaveBeenCalledTimes(1);
    const [deviceId, pageOrder, dashboardId] = setPageDefaultMock.mock.calls[0]!;
    expect(typeof deviceId).toBe('number');
    expect(deviceId).toBe(DEVICE_ID);
    expect(pageOrder).toBe(0);
    expect(typeof dashboardId).toBe('number');
    expect(dashboardId).toBe(5);
  });

  it('loads renderMode + minRenderIntervalSeconds and round-trips them on save (Phase 3, Req 3.1/3.2.1)', async () => {
    getDeviceMock.mockResolvedValue(
      makeDevice({ renderMode: 'scheduled', minRenderIntervalSeconds: 600 }),
    );
    const wrapper = mount(DeviceEdit);
    await settle();

    // Save without touching the controls — the loaded cadence values must be
    // preserved in the patch.
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(updateDeviceMock).toHaveBeenCalledTimes(1);
    const patch = updateDeviceMock.mock.calls[0]![1];
    expect(patch.renderMode).toBe('scheduled');
    expect(typeof patch.minRenderIntervalSeconds).toBe('number');
    expect(patch.minRenderIntervalSeconds).toBe(600);
  });

  it('edits the render-mode toggle + min-interval and sends the new values (Phase 3)', async () => {
    getDeviceMock.mockResolvedValue(
      makeDevice({ renderMode: 'lazy', minRenderIntervalSeconds: 300 }),
    );
    const wrapper = mount(DeviceEdit);
    await settle();

    // The Render_Mode controls live inside the collapsible Hardware section.
    await expandHardware(wrapper);
    await selectSegmented(wrapper, 'device-render-mode', /scheduled/i);
    await get(wrapper, 'device-min-render-interval').setValue(900);

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const patch = updateDeviceMock.mock.calls[0]![1];
    expect(patch.renderMode).toBe('scheduled');
    expect(patch.minRenderIntervalSeconds).toBe(900);
    expect(get(wrapper, 'device-render-mode-description').text().length).toBeGreaterThan(0);
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // orientation × colorModel enum space is small and fully enumerable, so we
  // drive fast-check across the exhaustive set rather than mounting the whole
  // view hundreds of times. Each case asserts the emitted patch preserves the
  // value TYPE/enum contract the backend accepts (Property 4 — Validates:
  // Requirements 6.5, 7.3).
  it('Property 4: any chosen orientation/colorModel enum round-trips as the correct string enum', async () => {
    const orientations = [
      { value: 'landscape', re: /landscape/i },
      { value: 'portrait', re: /portrait/i },
    ] as const;
    const colorModels = ['1bit-mono', 'gray-4', 'gray-16', '7-color', 'full-color'] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...orientations),
        fc.constantFrom(...colorModels),
        async (orientation, colorModel) => {
          // Seed the opposite orientation so the selection changes state.
          getDeviceMock.mockResolvedValue(
            makeDevice({
              orientation: orientation.value === 'landscape' ? 'portrait' : 'landscape',
            }),
          );
          updateDeviceMock.mockClear();
          updateDeviceMock.mockImplementation(async (_id, patch) => makeDevice(patch));

          const wrapper = mount(DeviceEdit);
          await settle();

          // Orientation + profile controls live inside the collapsible
          // Hardware Settings section, collapsed by default.
          await expandHardware(wrapper);
          await selectSegmented(wrapper, 'device-orientation', orientation.re);
          await get(wrapper, 'device-color-model').setValue(colorModel);

          await wrapper.get('form').trigger('submit.prevent');
          await flushPromises();

          const patch = updateDeviceMock.mock.calls[0]![1];
          expect(patch.orientation).toBe(orientation.value);
          expect(patch.colorModel).toBe(colorModel);
          // Contract: emitted enums are strings from the backend unions.
          expect(['landscape', 'portrait']).toContain(patch.orientation);
          expect(['1bit-mono', 'gray-4', 'gray-16', '7-color', 'full-color']).toContain(
            patch.colorModel,
          );
          expect(typeof patch.resolutionWidth).toBe('number');
          expect(typeof patch.resolutionHeight).toBe('number');
          wrapper.unmount();
        },
      ),
      // Two orientations × five color models.
      { numRuns: orientations.length * colorModels.length },
    );
  }, 20000);
});
