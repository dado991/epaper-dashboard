import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import fc from 'fast-check';

import AppSegmented from './components/controls/AppSegmented.vue';
import AppSwitch from './components/controls/AppSwitch.vue';
import AppSelect from './components/controls/AppSelect.vue';
import AppCombobox from './components/controls/AppCombobox.vue';
import AppSlider from './components/controls/AppSlider.vue';
import AppRadioGroup from './components/controls/AppRadioGroup.vue';

/**
 * Consolidated control-mapping contract regression (Task 15.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): every migrated control emits its correct value TYPE/enum, and the
 * resulting submit payload preserves that value-type/enum contract so the
 * backend accepts it — NOT byte-for-byte identical. Reorder/regroup/sensible
 * default adjustments are allowed as long as the payload stays contract-valid.
 *
 * This file COMPLEMENTS (does not duplicate) the per-form batch tests
 * (SettingsView / SetupWizard / DeviceCreate / DeviceEdit / ImmichForm /
 * WidgetFormShell / DashboardCreate / DashboardEdit). It provides ONE place
 * that:
 *
 *   1. Encodes the design §4 Control-Mapping Table as a single source of truth
 *      and asserts each migrated control TYPE emits the correct value
 *      type/enum (control-level round-trip). This is the readable "control
 *      mapping contract" overview:
 *        - AppSegmented  → the option's typed value (string enum OR number)
 *        - AppSwitch     → boolean
 *        - AppSelect     → the option's typed value (string enum, or a number
 *                          mapped back from the raw <select> string)
 *        - AppCombobox   → the option's typed value (string)
 *        - AppSlider     → number within [min, max]
 *        - AppRadioGroup → the option's typed value (string enum)
 *
 *   2. Runs a focused cross-form matrix that mounts the representative migrated
 *      forms and asserts the key migrated controls' emitted submit-payload
 *      value types/enums stay contract-valid (backend-accepted).
 *
 * The input spaces here are tiny enums, so Property 4 is checked by exhaustive
 * enumeration (faster and deterministic than a large fast-check run) except
 * where a numeric range warrants generated inputs (AppSlider), where fast-check
 * with ≥100 iterations is used. Heavy view mounts are kept minimal to avoid
 * adding to suite contention.
 *
 * Requirements: 6.5, 7.3, 9.3.
 */

// ---------------------------------------------------------------------------
// Part 1 — Control-type contract table (control-level Property 4).
// ---------------------------------------------------------------------------

/** Read the single emitted `update:modelValue` payload from a control wrapper. */
function lastEmitted<T>(wrapper: VueWrapper): T {
  const events = wrapper.emitted('update:modelValue');
  if (!events || events.length === 0) {
    throw new Error('control did not emit update:modelValue');
  }
  return events[events.length - 1]![0] as T;
}

describe('Control-mapping contract table — each migrated control TYPE round-trips its value contract (Property 4, Req 6.5/7.3)', () => {
  describe('AppSegmented → the option\u2019s typed value (string enum or number)', () => {
    it('emits a string enum for a string-valued option set', async () => {
      const options = [
        { value: 'landscape', label: 'Landscape' },
        { value: 'portrait', label: 'Portrait' },
      ] as const;

      for (const opt of options) {
        const wrapper = mount(AppSegmented, {
          props: { modelValue: opt.value === 'landscape' ? 'portrait' : 'landscape', options },
        });
        const target = wrapper
          .findAll('[role="radio"]')
          .find((o) => o.attributes('data-value') === opt.value);
        await target!.trigger('click');

        const emitted = lastEmitted<string>(wrapper);
        expect(typeof emitted).toBe('string');
        expect(emitted).toBe(opt.value);
        // Never coerced to another type.
        expect(typeof emitted).not.toBe('number');
        wrapper.unmount();
      }
    });

    it('emits a number for a numeric-valued option set (e.g. event-retention stops)', async () => {
      const options = [
        { value: 12, label: '12h' },
        { value: 24, label: '24h' },
        { value: 72, label: '3d' },
        { value: 168, label: '7d' },
      ] as const;

      for (const opt of options) {
        const wrapper = mount(AppSegmented, {
          props: { modelValue: opt.value === 12 ? 24 : 12, options },
        });
        const target = wrapper
          .findAll('[role="radio"]')
          .find((o) => o.attributes('data-value') === String(opt.value));
        await target!.trigger('click');

        const emitted = lastEmitted<number>(wrapper);
        expect(typeof emitted).toBe('number');
        expect(emitted).toBe(opt.value);
        wrapper.unmount();
      }
    });
  });

  describe('AppSwitch → boolean', () => {
    it('emits a boolean when toggled from either starting state', async () => {
      for (const start of [false, true]) {
        const wrapper = mount(AppSwitch, { props: { modelValue: start } });
        await wrapper.get('[role="switch"]').trigger('click');

        const emitted = lastEmitted<boolean>(wrapper);
        expect(typeof emitted).toBe('boolean');
        expect(emitted).toBe(!start);
        wrapper.unmount();
      }
    });
  });

  describe('AppSelect → the option\u2019s typed value (string enum, or number mapped back from the raw <select> string)', () => {
    it('emits a string enum for string-valued options', async () => {
      const options = [
        { value: 'none', label: 'None' },
        { value: 'solid', label: 'Solid' },
        { value: 'dashed', label: 'Dashed' },
        { value: 'dotted', label: 'Dotted' },
      ] as const;

      for (const opt of options) {
        const wrapper = mount(AppSelect, {
          props: { modelValue: opt.value === 'none' ? 'solid' : 'none', options },
        });
        await wrapper.get('select').setValue(opt.value);

        const emitted = lastEmitted<string>(wrapper);
        expect(typeof emitted).toBe('string');
        expect(emitted).toBe(opt.value);
        wrapper.unmount();
      }
    });

    it('maps the raw <select> string back to a NUMBER option so the numeric contract survives', async () => {
      // Native <select> values are always strings; AppSelect must map them back
      // to the typed option value (design §4 note). This guards the
      // "number where applicable" mapping in the contract table.
      const options = [
        { value: 1, label: 'One' },
        { value: 2, label: 'Two' },
        { value: 3, label: 'Three' },
      ] as const;

      const wrapper = mount(AppSelect, { props: { modelValue: 1, options } });
      // The change handler receives the string "3"; the control must re-type it.
      await wrapper.get('select').setValue('3');

      const emitted = lastEmitted<number>(wrapper);
      expect(typeof emitted).toBe('number');
      expect(emitted).toBe(3);
      wrapper.unmount();
    });
  });

  describe('AppCombobox → the option\u2019s typed value (string)', () => {
    // jsdom lacks CSS.escape and Element.scrollIntoView, which AppCombobox uses
    // when the active option changes; polyfill them so option selection does not
    // raise unhandled errors (test-environment shim only).
    beforeAll(() => {
      const g = globalThis as unknown as { CSS?: { escape?: (v: string) => string } };
      if (!g.CSS) g.CSS = {};
      if (typeof g.CSS.escape !== 'function') {
        g.CSS.escape = (value: string) => String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
      }
      if (typeof Element.prototype.scrollIntoView !== 'function') {
        Element.prototype.scrollIntoView = () => {};
      }
    });

    it('emits the selected option string value', async () => {
      const options = [
        { value: 'UTC', label: 'UTC' },
        { value: 'Europe/Rome', label: 'Europe/Rome' },
        { value: 'America/New_York', label: 'America/New_York' },
      ] as const;

      const wrapper = mount(AppCombobox, { props: { modelValue: 'UTC', options } });
      const input = wrapper.get('input');
      await input.trigger('focus');
      await input.setValue('Europe/Rome');
      const option = wrapper
        .findAll('[role="option"]')
        .find((o) => o.text().includes('Europe/Rome'));
      await option!.trigger('mousedown');

      const emitted = lastEmitted<string>(wrapper);
      expect(typeof emitted).toBe('string');
      expect(emitted).toBe('Europe/Rome');
      wrapper.unmount();
    });
  });

  describe('AppSlider → number within [min, max]', () => {
    it('emits a number for representative in-range and out-of-range inputs', async () => {
      const wrapper = mount(AppSlider, { props: { modelValue: 60, min: 15, max: 1440, step: 15 } });
      const number = wrapper.get('[data-testid="slider-number"]');

      await number.setValue('120');
      await number.trigger('change');
      let emitted = lastEmitted<number>(wrapper);
      expect(typeof emitted).toBe('number');
      expect(emitted).toBe(120);

      // Out-of-range inputs are clamped, staying within [min, max].
      await number.setValue('99999');
      await number.trigger('change');
      emitted = lastEmitted<number>(wrapper);
      expect(typeof emitted).toBe('number');
      expect(emitted).toBe(1440);
      wrapper.unmount();
    });

    it('Property 4: any generated numeric input emits a number clamped to [min, max]', async () => {
      const MIN = 0;
      const MAX = 255;
      await fc.assert(
        fc.property(fc.integer({ min: -1000, max: 5000 }), (raw) => {
          const wrapper = mount(AppSlider, {
            // Seed a mid value so most generated inputs are a real change.
            props: { modelValue: 128, min: MIN, max: MAX, step: 1 },
          });
          const number = wrapper.get('[data-testid="slider-number"]');
          number.setValue(String(raw));
          number.trigger('change');

          const events = wrapper.emitted('update:modelValue');
          if (events && events.length > 0) {
            const emitted = events[events.length - 1]![0] as number;
            expect(typeof emitted).toBe('number');
            expect(emitted).toBeGreaterThanOrEqual(MIN);
            expect(emitted).toBeLessThanOrEqual(MAX);
          }
          wrapper.unmount();
        }),
        { numRuns: 100 },
      );
    });
  });

  describe('AppRadioGroup → the option\u2019s typed value (string enum)', () => {
    it('emits the grayscale conversion string enum for every option', async () => {
      const options = [
        { value: 'none', label: 'None' },
        { value: 'dither', label: 'Dither' },
        { value: 'threshold', label: 'Threshold' },
        { value: 'grayscale4', label: 'Grayscale 4' },
        { value: 'dither4', label: 'Dither 4' },
      ] as const;

      for (const opt of options) {
        const wrapper = mount(AppRadioGroup, {
          props: { modelValue: opt.value === 'none' ? 'dither' : 'none', options },
        });
        const target = wrapper
          .findAll('[role="radio"]')
          .find((o) => o.attributes('data-testid') === `radio-option-${opt.value}`);
        await target!.trigger('click');

        const emitted = lastEmitted<string>(wrapper);
        expect(typeof emitted).toBe('string');
        expect(emitted).toBe(opt.value);
        expect(['none', 'dither', 'threshold', 'grayscale4', 'dither4']).toContain(emitted);
        wrapper.unmount();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Part 2 — Cross-form matrix: representative migrated forms preserve their
// submit-payload value-type/enum contract (view-level Property 4).
// ---------------------------------------------------------------------------

// Router is shared across every migrated view/form.
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

// Backend api mock. The migrated views call these on submit; we assert on the
// captured payloads' TYPES/enums, never a real backend. `importOriginal` keeps
// the real ApiError + type-only exports the views rely on.
const settingsUpdate = vi.fn();
const deviceCreate = vi.fn();
const dashboardCreate = vi.fn();
const widgetUpdate = vi.fn();

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    // Settings
    getSettings: vi.fn(),
    getMe: vi.fn(),
    updateSettings: (...a: unknown[]) => settingsUpdate(...a),
    updateCredentials: vi.fn(),
    // Devices
    createDevice: (...a: unknown[]) => deviceCreate(...a),
    listDashboards: vi.fn(),
    resolveImageBaseUrl: vi.fn(),
    // Dashboards
    createDashboard: (...a: unknown[]) => dashboardCreate(...a),
    getLayoutTemplates: vi.fn(),
    listLayouts: vi.fn(),
    // Widgets
    updateWidget: (...a: unknown[]) => widgetUpdate(...a),
  };
});

// Imports must come after vi.mock('./api') is declared (vi.mock is hoisted, so
// ordering is safe, but keeping them here documents the dependency).
import SettingsView from './views/SettingsView.vue';
import DeviceCreate from './views/DeviceCreate.vue';
import DashboardCreate from './views/DashboardCreate.vue';
import WidgetFormShell from './components/widgets/WidgetFormShell.vue';
import ImmichForm from './components/widgets/ImmichForm.vue';
import {
  getSettings,
  getMe,
  listDashboards,
  resolveImageBaseUrl,
  getLayoutTemplates,
  listLayouts,
  type SettingsView as SettingsViewData,
  type Layout,
  type LayoutTemplate,
} from './api';
import { useTheme } from './composables/useTheme';

// SettingsView applies the theme live; mock the composable so it does not touch
// the shared <html> singleton.
const applyThemeMock = vi.fn();
vi.mock('./composables/useTheme', () => ({
  useTheme: vi.fn(() => ({ applyTheme: applyThemeMock })),
}));

const getSettingsMock = vi.mocked(getSettings);
const getMeMock = vi.mocked(getMe);
const listDashboardsMock = vi.mocked(listDashboards);
const resolveImageBaseUrlMock = vi.mocked(resolveImageBaseUrl);
const getLayoutTemplatesMock = vi.mocked(getLayoutTemplates);
const listLayoutsMock = vi.mocked(listLayouts);

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function makeSettings(overrides: Partial<SettingsViewData> = {}): SettingsViewData {
  return {
    timezone: 'UTC',
    unitSystem: 'metric',
    language: 'en',
    locale: 'en',
    eventRetentionHours: 72,
    theme: 'light',
    ...overrides,
  };
}

function makeTemplates(): Record<string, LayoutTemplate> {
  return {
    single: { label: 'Single', slotCount: 1, columns: 1, rows: 1, slots: [] },
    '2x1': { label: '2 x 1', slotCount: 2, columns: 2, rows: 1, slots: [] },
  };
}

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
  ];
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

/** Click the AppSegmented option whose data-value matches `value`. */
async function selectSegmentedValue(
  wrapper: VueWrapper,
  testId: string,
  value: string,
): Promise<void> {
  const option = get(wrapper, testId)
    .findAll('[role="radio"]')
    .find((o) => o.attributes('data-value') === value);
  if (!option) throw new Error(`No segmented option "${value}" in ${testId}`);
  await option.trigger('click');
}

/**
 * The expected value-type/enum contract for the key migrated control of each
 * representative form. This is the single readable overview that documents,
 * per form, which migrated control feeds which payload field and what
 * type/enum the backend must receive.
 */
interface FormContract {
  form: string;
  control: string;
  testId: string;
  payloadField: string;
  kind: 'string-enum' | 'boolean' | 'number';
  enum?: readonly (string | number)[];
}

const FORM_CONTRACTS: FormContract[] = [
  {
    form: 'SettingsView',
    control: 'AppSegmented',
    testId: 'settings-unit-system',
    payloadField: 'unitSystem',
    kind: 'string-enum',
    enum: ['metric', 'imperial'],
  },
  {
    form: 'DeviceCreate',
    control: 'AppSegmented',
    testId: 'device-orientation',
    payloadField: 'orientation',
    kind: 'string-enum',
    enum: ['landscape', 'portrait'],
  },
  {
    form: 'DashboardCreate',
    control: 'AppSegmented',
    testId: 'dashboard-color-mode',
    payloadField: 'colorMode',
    kind: 'string-enum',
    enum: ['monochrome', 'color'],
  },
  {
    form: 'WidgetFormShell',
    control: 'AppRadioGroup',
    testId: 'widget-conversion-mode',
    payloadField: 'conversionMode',
    kind: 'string-enum',
    enum: ['none', 'dither', 'threshold', 'grayscale4', 'dither4'],
  },
];

// A minimal type-form for WidgetFormShell's scoped slot (mirrors StaticTextForm).
const StubTypeForm = defineComponent({
  name: 'StubTypeForm',
  setup(_, { expose }) {
    expose({ buildConfig: () => ({ text: 'hello' }) });
    return () => h('div', { 'data-testid': 'stub-type-form' });
  },
});

describe('Cross-form control-mapping matrix — migrated forms preserve their submit-payload contract (Property 4, Req 6.5/7.3/9.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Settings
    getSettingsMock.mockResolvedValue(makeSettings());
    getMeMock.mockResolvedValue({ username: 'admin' });
    settingsUpdate.mockImplementation(async (patch) => makeSettings(patch));
    vi.mocked(useTheme).mockReturnValue({
      applyTheme: applyThemeMock,
    } as unknown as ReturnType<typeof useTheme>);
    // Devices
    deviceCreate.mockResolvedValue({
      id: 1,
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
      createdAt: new Date().toISOString(),
      deviceToken: 'tok_abc123',
    });
    listDashboardsMock.mockResolvedValue([]);
    resolveImageBaseUrlMock.mockResolvedValue('http://lan.local:8081');
    // Dashboards
    getLayoutTemplatesMock.mockResolvedValue(makeTemplates());
    listLayoutsMock.mockResolvedValue(makeLayouts());
    dashboardCreate.mockResolvedValue({
      id: 42,
      name: 'New',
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
    });
    // Widgets
    widgetUpdate.mockResolvedValue(undefined);
  });

  it('documents one control→value-contract row per representative form (single source of truth)', () => {
    // A readable overview asserting the contract table is complete + well-typed.
    expect(FORM_CONTRACTS.map((c) => c.form)).toEqual([
      'SettingsView',
      'DeviceCreate',
      'DashboardCreate',
      'WidgetFormShell',
    ]);
    for (const c of FORM_CONTRACTS) {
      expect(c.kind).toBe('string-enum');
      expect(c.enum && c.enum.length).toBeGreaterThan(1);
    }
  });

  it('SettingsView: AppSegmented unitSystem round-trips every enum as a string the patch keeps', async () => {
    for (const value of ['metric', 'imperial'] as const) {
      settingsUpdate.mockClear();
      getSettingsMock.mockResolvedValue(
        makeSettings({ unitSystem: value === 'metric' ? 'imperial' : 'metric' }),
      );
      const wrapper = mount(SettingsView);
      await flushPromises();
      await flushPromises();

      await selectSegmentedValue(wrapper, 'settings-unit-system', value);
      await wrapper.get('form').trigger('submit.prevent');
      await flushPromises();

      const patch = settingsUpdate.mock.calls[0]![0];
      expect(typeof patch.unitSystem).toBe('string');
      expect(['metric', 'imperial']).toContain(patch.unitSystem);
      expect(patch.unitSystem).toBe(value);
      wrapper.unmount();
    }
  });

  it('DeviceCreate: AppSegmented orientation round-trips every enum as a string the payload keeps', async () => {
    for (const value of ['landscape', 'portrait'] as const) {
      deviceCreate.mockClear();
      const wrapper = mount(DeviceCreate);
      await flushPromises();

      await get(wrapper, 'device-name').setValue('Device');
      await selectSegmentedValue(wrapper, 'device-orientation', value);
      await wrapper.get('form').trigger('submit.prevent');
      await flushPromises();

      const payload = deviceCreate.mock.calls[0]![0];
      expect(typeof payload.orientation).toBe('string');
      expect(['landscape', 'portrait']).toContain(payload.orientation);
      expect(payload.orientation).toBe(value);
      // Numeric resolutions stay numeric regardless of the enum selection.
      expect(typeof payload.resolutionWidth).toBe('number');
      expect(typeof payload.resolutionHeight).toBe('number');
      wrapper.unmount();
    }
  });

  it('DashboardCreate: AppSegmented colorMode + AppSwitch background stay contract-valid (enum string / transparent|hex)', async () => {
    for (const value of ['monochrome', 'color'] as const) {
      dashboardCreate.mockClear();
      const wrapper = mount(DashboardCreate);
      await flushPromises();

      await get(wrapper, 'dashboard-name').setValue('Dash');
      await selectSegmentedValue(wrapper, 'dashboard-color-mode', value);
      await wrapper.get('form').trigger('submit.prevent');
      await flushPromises();

      const payload = dashboardCreate.mock.calls[0]![0];
      expect(typeof payload.colorMode).toBe('string');
      expect(['monochrome', 'color']).toContain(payload.colorMode);
      expect(payload.colorMode).toBe(value);
      // AppSwitch-backed background is either the 'transparent' sentinel or a hex.
      expect(
        payload.boxBackground === 'transparent' || HEX_RE.test(payload.boxBackground ?? ''),
      ).toBe(true);
      wrapper.unmount();
    }
  });

  it('WidgetFormShell: AppRadioGroup conversionMode round-trips every enum as a string in config', async () => {
    const modes = ['none', 'dither', 'threshold', 'grayscale4', 'dither4'] as const;
    for (const mode of modes) {
      widgetUpdate.mockClear();
      widgetUpdate.mockResolvedValue(undefined);
      const wrapper = mount(WidgetFormShell, {
        props: {
          widgetId: 7,
          widgetType: 'static_text',
          initialName: 'W',
          initialRefreshIntervalMinutes: 60,
          initialConversionMode: mode === 'dither' ? 'none' : 'dither',
          initialThresholdValue: 128,
        },
        slots: {
          default: `
            <template #default="{ setTypeFormRef }">
              <StubTypeForm :ref="setTypeFormRef" />
            </template>
          `,
        },
        global: { components: { StubTypeForm } },
      });

      const option = get(wrapper, 'widget-conversion-mode')
        .findAll('[role="radio"]')
        .find((o) => o.attributes('data-testid') === `radio-option-${mode}`);
      await option!.trigger('click');
      await wrapper.get('form').trigger('submit.prevent');
      await flushPromises();

      const config = widgetUpdate.mock.calls[0]![1].config as Record<string, unknown>;
      expect(typeof config.conversionMode).toBe('string');
      expect(['none', 'dither', 'threshold', 'grayscale4', 'dither4']).toContain(
        config.conversionMode,
      );
      expect(config.conversionMode).toBe(mode);
      if (mode === 'threshold') {
        expect(typeof config.thresholdValue).toBe('number');
      } else {
        expect(config).not.toHaveProperty('thresholdValue');
      }
      wrapper.unmount();
    }
  });

  it('ImmichForm: migrated controls emit the correct value types/enums into buildConfig (segmented enums, switch boolean, select enum)', async () => {
    interface ImmichFormVm {
      buildConfig: () => Record<string, unknown>;
    }
    const wrapper = mount(ImmichForm, { props: { initialConfig: {}, widgetId: 1 } });

    // AppSegmented → string enum.
    await selectSegmentedValue(wrapper, 'widget-cfg-immich-source', 'favorites');
    await selectSegmentedValue(wrapper, 'widget-cfg-immich-fit', 'contain');
    // AppSwitch → boolean.
    const photosOnly = get(wrapper, 'widget-cfg-immich-photos-only');
    if (photosOnly.attributes('aria-checked') !== 'true') await photosOnly.trigger('click');
    // AppSelect → string enum.
    await get(wrapper, 'widget-cfg-immich-position').setValue('top');

    const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();

    expect(typeof cfg.source).toBe('string');
    expect(['memories', 'favorites', 'album']).toContain(cfg.source);
    expect(cfg.source).toBe('favorites');

    expect(typeof cfg.fitMode).toBe('string');
    expect(['cover', 'contain', 'fill']).toContain(cfg.fitMode);
    expect(cfg.fitMode).toBe('contain');

    expect(typeof cfg.photosOnly).toBe('boolean');
    expect(cfg.photosOnly).toBe(true);

    expect(typeof cfg.objectPosition).toBe('string');
    expect(['center', 'top', 'bottom', 'left', 'right']).toContain(cfg.objectPosition);
    expect(cfg.objectPosition).toBe('top');

    wrapper.unmount();
  });
});
