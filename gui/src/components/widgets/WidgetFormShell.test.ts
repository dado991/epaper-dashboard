import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import WidgetFormShell from './WidgetFormShell.vue';

/**
 * Contract-valid payload tests for Batch 4c — WidgetFormShell (Task 11.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated shell control emits its correct value TYPE/enum and
 * the `updateWidget(widgetId, payload)` payload preserves the value-type/enum
 * contract the backend accepts — NOT byte-for-byte identical.
 *
 * Migrated controls (Task 11.1):
 *   Grayscale Conversion Method → AppRadioGroup (widget-conversion-mode)
 *       → string enum 'none'|'dither'|'threshold'|'grayscale4'|'dither4'
 *   Refresh interval            → AppSlider (widget-refresh) → number (15..1440, step 15)
 *   Threshold (threshold only)  → AppSlider (widget-threshold-value) → number (0..255, step 1)
 *
 * The shell submits via updateWidget(widgetId, { name, type, config:{
 * conversionMode, ...typeConfig, thresholdValue? }, refreshIntervalMinutes? }).
 *
 * `../../api` (updateWidget, ApiError) and vue-router's `useRouter` are mocked
 * so submission is observable without a real backend or router. A minimal
 * type-form is provided through the scoped slot / setTypeFormRef so the shell
 * merges a realistic typeConfig.
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

const updateWidgetMock = vi.fn();

vi.mock('../../api', () => {
  // Defined inside the factory because vi.mock is hoisted above module-scope
  // declarations. The shell imports ApiError for its error branch; the tests
  // exercise the success path, so a minimal stand-in suffices.
  class ApiError extends Error {
    constructor(
      public status: number,
      public body: unknown,
    ) {
      super('ApiError');
      this.name = 'ApiError';
    }
  }
  return {
    updateWidget: (...args: unknown[]) => updateWidgetMock(...args),
    ApiError,
  };
});

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

// Minimal type-specific form registered via the scoped slot's setTypeFormRef.
// It exposes buildConfig() returning a fixed typeConfig, mirroring how the real
// widget forms (e.g. StaticTextForm) contribute their own config keys.
const StubTypeForm = defineComponent({
  name: 'StubTypeForm',
  setup(_, { expose }) {
    expose({ buildConfig: () => ({ text: 'hello' }) });
    return () => h('div', { 'data-testid': 'stub-type-form' });
  },
});

function mountShell(overrides: Record<string, unknown> = {}) {
  return mount(WidgetFormShell, {
    props: {
      widgetId: 42,
      widgetType: 'static_text',
      initialName: 'My Widget',
      initialRefreshIntervalMinutes: 60,
      initialConversionMode: 'dither',
      initialThresholdValue: 128,
      ...overrides,
    },
    slots: {
      // The shell passes { setTypeFormRef } into the default slot; wire the stub
      // form's exposed API into the shell via a ref callback.
      default: `
        <template #default="{ setTypeFormRef }">
          <StubTypeForm :ref="setTypeFormRef" />
        </template>
      `,
    },
    global: {
      components: { StubTypeForm },
    },
  });
}

/** Click the AppRadioGroup option whose data-testid encodes the given value. */
async function selectConversion(wrapper: VueWrapper, value: string): Promise<void> {
  const group = wrapper.get('[data-testid="widget-conversion-mode"]');
  const option = group
    .findAll('[role="radio"]')
    .find((o) => o.attributes('data-testid') === `radio-option-${value}`);
  if (!option) throw new Error(`No conversion option "${value}"`);
  await option.trigger('click');
}

/** Drive an AppSlider (by its outer testid) via the bound native number input. */
async function setSlider(wrapper: VueWrapper, testId: string, value: number): Promise<void> {
  const slider = wrapper.get(`[data-testid="${testId}"]`);
  const number = slider.get('[data-testid="slider-number"]');
  await number.setValue(String(value));
  await number.trigger('change');
}

async function submit(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('form').trigger('submit.prevent');
  await flushPromises();
}

describe('WidgetFormShell contract-valid payload (Batch 4c, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateWidgetMock.mockResolvedValue(undefined);
  });

  it('submits a contract-valid payload with default controls (Req 9.3)', async () => {
    const wrapper = mountShell();
    await submit(wrapper);

    expect(updateWidgetMock).toHaveBeenCalledTimes(1);
    const [id, payload] = updateWidgetMock.mock.calls[0]!;
    expect(id).toBe(42);

    expect(typeof payload.name).toBe('string');
    expect(payload.name).toBe('My Widget');
    expect(payload.type).toBe('static_text');

    const config = payload.config as Record<string, unknown>;
    expect(typeof config.conversionMode).toBe('string');
    expect(['none', 'dither', 'threshold', 'grayscale4', 'dither4']).toContain(
      config.conversionMode,
    );
    // Default (dither) does not add a threshold value.
    expect(config).not.toHaveProperty('thresholdValue');
    // The merged type config is present.
    expect(config.text).toBe('hello');

    // static_text hides the refresh interval, so it must not be in the payload.
    expect(payload).not.toHaveProperty('refreshIntervalMinutes');
  });

  it('AppRadioGroup emits the conversion string enum in config.conversionMode (Req 6.5, 7.3)', async () => {
    const wrapper = mountShell({ initialConversionMode: 'dither' });

    await selectConversion(wrapper, 'grayscale4');
    await submit(wrapper);

    const config = updateWidgetMock.mock.calls[0]![1].config as Record<string, unknown>;
    expect(typeof config.conversionMode).toBe('string');
    expect(config.conversionMode).toBe('grayscale4');
  });

  it('selecting threshold reveals the threshold slider and emits a numeric thresholdValue (Req 7.3)', async () => {
    const wrapper = mountShell({ initialConversionMode: 'dither' });

    // The threshold slider is hidden until 'threshold' is selected.
    expect(wrapper.find('[data-testid="widget-threshold-value"]').exists()).toBe(false);

    await selectConversion(wrapper, 'threshold');
    expect(wrapper.find('[data-testid="widget-threshold-value"]').exists()).toBe(true);

    await setSlider(wrapper, 'widget-threshold-value', 200);
    await submit(wrapper);

    const config = updateWidgetMock.mock.calls[0]![1].config as Record<string, unknown>;
    expect(config.conversionMode).toBe('threshold');
    expect(typeof config.thresholdValue).toBe('number');
    expect(config.thresholdValue).toBe(200);
  });

  it('AppSlider refresh interval emits a number in refreshIntervalMinutes for non-static types (Req 7.3)', async () => {
    // A type that shows the refresh interval (e.g. datetime).
    const wrapper = mountShell({ widgetType: 'datetime', initialRefreshIntervalMinutes: 60 });

    await setSlider(wrapper, 'widget-refresh', 15);
    await submit(wrapper);

    const payload = updateWidgetMock.mock.calls[0]![1];
    expect(typeof payload.refreshIntervalMinutes).toBe('number');
    expect(payload.refreshIntervalMinutes).toBe(15);
  });

  it('buildFullConfig() reflects the conversion enum and threshold number without submitting', async () => {
    const wrapper = mountShell({ initialConversionMode: 'dither' });

    await selectConversion(wrapper, 'threshold');
    await setSlider(wrapper, 'widget-threshold-value', 90);

    const build = (wrapper.vm as unknown as { buildFullConfig: () => Record<string, unknown> })
      .buildFullConfig;
    const config = build();
    expect(config.conversionMode).toBe('threshold');
    expect(typeof config.thresholdValue).toBe('number');
    expect(config.thresholdValue).toBe(90);
    // Merged type config is preserved.
    expect(config.text).toBe('hello');
  });

  it('Property 4: any chosen conversion enum round-trips as the correct string enum', async () => {
    const modes = ['none', 'dither', 'threshold', 'grayscale4', 'dither4'] as const;

    for (const mode of modes) {
      updateWidgetMock.mockClear();
      updateWidgetMock.mockResolvedValue(undefined);
      // Seed a different starting mode so every selection is a real change.
      const start = mode === 'dither' ? 'none' : 'dither';
      const wrapper = mountShell({ initialConversionMode: start });

      await selectConversion(wrapper, mode);
      await submit(wrapper);

      const config = updateWidgetMock.mock.calls[0]![1].config as Record<string, unknown>;
      expect(typeof config.conversionMode).toBe('string');
      expect(config.conversionMode).toBe(mode);
      if (mode === 'threshold') {
        expect(typeof config.thresholdValue).toBe('number');
      } else {
        expect(config).not.toHaveProperty('thresholdValue');
      }
      wrapper.unmount();
    }
  });
});
