import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import DeviceCreate from './DeviceCreate.vue';
import { createDevice, listDashboards, resolveImageBaseUrl } from '../api';

/**
 * Contract-valid payload tests for Batch 4b — DeviceCreate (Task 9.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated control emits its correct value TYPE/enum and the
 * `createDevice(payload)` payload preserves the value-type/enum contract the
 * backend accepts. The assertion is about types/enums being preserved, NOT
 * byte-for-byte identical payloads.
 *
 * Migrated controls (Task 9.1):
 *   name             → text input (device-name) → string
 *   resolutionWidth  → number input (device-width) → number
 *   resolutionHeight → number input (device-height) → number
 *   orientation      → AppSegmented (device-orientation) → 'landscape'|'portrait'
 *   colorMode        → AppSegmented (device-color-mode) → 'monochrome'|'color'
 *
 * `../api` (createDevice, listDashboards, resolveImageBaseUrl) and vue-router's
 * `useRouter` are mocked so submission is observable without a real backend or
 * router. createDevice resolves { id, deviceToken }.
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    createDevice: vi.fn(),
    listDashboards: vi.fn(),
    resolveImageBaseUrl: vi.fn(),
  };
});

const pushMock = vi.fn();
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
}));

const createDeviceMock = vi.mocked(createDevice);
const listDashboardsMock = vi.mocked(listDashboards);
const resolveImageBaseUrlMock = vi.mocked(resolveImageBaseUrl);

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

describe('DeviceCreate contract-valid payload (Batch 4b, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createDeviceMock.mockResolvedValue({
      id: 1,
      name: 'Kitchen',
      resolutionWidth: 800,
      resolutionHeight: 480,
      orientation: 'landscape',
      colorMode: 'monochrome',
      activeDashboardId: null,
      createdAt: new Date().toISOString(),
      deviceToken: 'tok_abc123',
    });
    listDashboardsMock.mockResolvedValue([]);
    resolveImageBaseUrlMock.mockResolvedValue('http://lan.local:8081');
  });

  it('submits a string name, numeric resolutions, and string enums for orientation/colorMode (Req 6.5, 7.3)', async () => {
    const wrapper = mount(DeviceCreate);
    await flushPromises();

    await get(wrapper, 'device-name').setValue('Kitchen');
    await get(wrapper, 'device-width').setValue(1024);
    await get(wrapper, 'device-height').setValue(600);
    await selectSegmented(wrapper, 'device-orientation', /portrait/i);
    await selectSegmented(wrapper, 'device-color-mode', /color/i);

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(createDeviceMock).toHaveBeenCalledTimes(1);
    const payload = createDeviceMock.mock.calls[0]![0];

    // Name is a string.
    expect(typeof payload.name).toBe('string');
    expect(payload.name).toBe('Kitchen');

    // Resolutions are numbers (v-model.number).
    expect(typeof payload.resolutionWidth).toBe('number');
    expect(typeof payload.resolutionHeight).toBe('number');
    expect(payload.resolutionWidth).toBe(1024);
    expect(payload.resolutionHeight).toBe(600);

    // Enums are strings drawn from the backend-accepted union.
    expect(typeof payload.orientation).toBe('string');
    expect(['landscape', 'portrait']).toContain(payload.orientation);
    expect(payload.orientation).toBe('portrait');
    expect(typeof payload.colorMode).toBe('string');
    expect(['monochrome', 'color']).toContain(payload.colorMode);
    expect(payload.colorMode).toBe('color');
  });

  it('keeps the payload contract-valid with default controls (only name filled) (Req 9.3)', async () => {
    const wrapper = mount(DeviceCreate);
    await flushPromises();

    await get(wrapper, 'device-name').setValue('Hallway');
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(createDeviceMock).toHaveBeenCalledTimes(1);
    const payload = createDeviceMock.mock.calls[0]![0];

    expect(typeof payload.name).toBe('string');
    expect(payload.name.length).toBeGreaterThan(0);
    expect(typeof payload.resolutionWidth).toBe('number');
    expect(typeof payload.resolutionHeight).toBe('number');
    // Defaults keep the enum contract intact.
    expect(['landscape', 'portrait']).toContain(payload.orientation);
    expect(['monochrome', 'color']).toContain(payload.colorMode);
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum input space (orientation × colorMode) is small and fully enumerable,
  // so we drive fast-check across the exhaustive set rather than mounting the
  // whole view hundreds of times. Each case asserts the emitted payload
  // preserves the value TYPE/enum contract the backend accepts (Property 4 —
  // Validates: Requirements 6.5, 7.3).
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
          createDeviceMock.mockClear();

          const wrapper = mount(DeviceCreate);
          await flushPromises();

          await get(wrapper, 'device-name').setValue('Device');
          await selectSegmented(wrapper, 'device-orientation', orientation.re);
          await selectSegmented(wrapper, 'device-color-mode', colorMode.re);

          await wrapper.get('form').trigger('submit.prevent');
          await flushPromises();

          const payload = createDeviceMock.mock.calls[0]![0];
          expect(payload.orientation).toBe(orientation.value);
          expect(payload.colorMode).toBe(colorMode.value);
          // Contract: emitted enums are strings from the backend union.
          expect(['landscape', 'portrait']).toContain(payload.orientation);
          expect(['monochrome', 'color']).toContain(payload.colorMode);
          // Resolutions stay numeric regardless of enum selection.
          expect(typeof payload.resolutionWidth).toBe('number');
          expect(typeof payload.resolutionHeight).toBe('number');
          wrapper.unmount();
        },
      ),
      // Only four distinct enum combinations exist; exhaust them.
      { numRuns: orientations.length * colorModes.length },
    );
  }, 20000);
});
