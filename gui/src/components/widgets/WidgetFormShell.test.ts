import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import WidgetFormShell from './WidgetFormShell.vue';

/**
 * WidgetFormShell submit-payload tests.
 *
 * Conversion (the former Grayscale Conversion section with its
 * conversionMode/thresholdValue config keys) was removed in Phase 4: rendering
 * conversion is applied per device profile at render time, never a per-widget
 * setting (Req 9.1). The shell must NOT write `conversionMode` /
 * `thresholdValue` into the saved or preview config.
 *
 * Remaining shell controls:
 *   Name                   → text input (widget-name) → string
 *   Minimum fetch interval → AppSlider (widget-refresh) → number (0..1440, step 15, remote only)
 *
 * The shell submits via updateWidget(widgetId, { name, type, config:{
 * ...typeConfig }, minFetchIntervalMinutes? }).
 *
 * `../../api` (updateWidget, ApiError) and vue-router's `useRouter` are mocked
 * so submission is observable without a real backend or router. A minimal
 * type-form is provided through the scoped slot / setTypeFormRef so the shell
 * merges a realistic typeConfig.
 *
 * Requirements: 9.1, 2.5, 3.6, 3.7.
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
      initialMinFetchIntervalMinutes: 60,
      dataSource: 'static' as const,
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

describe('WidgetFormShell submit payload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateWidgetMock.mockResolvedValue(undefined);
  });

  it('submits a payload with name, type and the merged type config (no conversion keys)', async () => {
    const wrapper = mountShell();
    await submit(wrapper);

    expect(updateWidgetMock).toHaveBeenCalledTimes(1);
    const [id, payload] = updateWidgetMock.mock.calls[0]!;
    expect(id).toBe(42);

    expect(typeof payload.name).toBe('string');
    expect(payload.name).toBe('My Widget');
    expect(payload.type).toBe('static_text');

    const config = payload.config as Record<string, unknown>;
    // The merged type config is present.
    expect(config.text).toBe('hello');

    // Conversion keys were removed in Phase 4 (Req 9.1): the GUI must not write
    // conversionMode / thresholdValue into the saved config.
    expect(config).not.toHaveProperty('conversionMode');
    expect(config).not.toHaveProperty('thresholdValue');

    // static_text hides the fetch interval, so it must not be in the payload.
    expect(payload).not.toHaveProperty('minFetchIntervalMinutes');
  });

  it('does not render the Grayscale Conversion section or its controls (Req 9.1)', () => {
    const wrapper = mountShell();
    expect(wrapper.find('[data-testid="widget-conversion-collapsible"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="widget-conversion-mode"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="widget-threshold-value"]').exists()).toBe(false);
  });

  it('AppSlider fetch interval emits a number in minFetchIntervalMinutes for remote widgets (Req 2.5, 3.6)', async () => {
    // Only remote widgets show the minimum fetch interval. Computed/static
    // widgets (e.g. datetime) hide it per Req 2.5.
    const wrapper = mountShell({
      widgetType: 'weather',
      dataSource: 'remote' as const,
      initialMinFetchIntervalMinutes: 60,
    });

    await setSlider(wrapper, 'widget-refresh', 15);
    await submit(wrapper);

    const payload = updateWidgetMock.mock.calls[0]![1];
    expect(typeof payload.minFetchIntervalMinutes).toBe('number');
    expect(payload.minFetchIntervalMinutes).toBe(15);
  });

  it('allows 0 ("No limit") for the minimum fetch interval on remote widgets (Req 3.6)', async () => {
    const wrapper = mountShell({
      widgetType: 'weather',
      dataSource: 'remote' as const,
      initialMinFetchIntervalMinutes: 60,
    });

    await setSlider(wrapper, 'widget-refresh', 0);
    expect(wrapper.get('[data-testid="widget-refresh-value"]').text()).toContain('No limit');

    await submit(wrapper);
    const payload = updateWidgetMock.mock.calls[0]![1];
    expect(payload.minFetchIntervalMinutes).toBe(0);
  });

  it('shows a quota warning only for remote widgets whose dailyQuota is true (Req 3.7)', async () => {
    // No warning when dailyQuota is false.
    const noQuota = mountShell({
      widgetType: 'weather',
      dataSource: 'remote' as const,
      dailyQuota: false,
      initialMinFetchIntervalMinutes: 60,
    });
    expect(noQuota.find('[data-testid="widget-quota-warning"]').exists()).toBe(false);

    // Warning present with an approximate calls/day figure when dailyQuota is true.
    const quota = mountShell({
      widgetType: 'weather',
      dataSource: 'remote' as const,
      dailyQuota: true,
      initialMinFetchIntervalMinutes: 60,
    });
    const warning = quota.get('[data-testid="widget-quota-warning"]');
    // floor(1440 / 60) = 24 calls/day.
    expect(warning.text()).toContain('24 calls/day');

    // At 0 the warning states it fetches on every render.
    await setSlider(quota, 'widget-refresh', 0);
    expect(quota.get('[data-testid="widget-quota-warning"]').text()).toContain(
      'fetches on every render',
    );
  });

  it('does not show the quota warning for non-remote widgets even if dailyQuota is true (Req 2.5, 3.7)', async () => {
    const wrapper = mountShell({
      widgetType: 'datetime',
      dataSource: 'computed' as const,
      dailyQuota: true,
    });
    expect(wrapper.find('[data-testid="widget-quota-warning"]').exists()).toBe(false);
  });

  it('hides the fetch interval for computed widgets so no minFetchIntervalMinutes is submitted (Req 2.5)', async () => {
    const wrapper = mountShell({ widgetType: 'datetime', dataSource: 'computed' as const });

    expect(wrapper.find('[data-testid="widget-refresh"]').exists()).toBe(false);

    await submit(wrapper);

    const payload = updateWidgetMock.mock.calls[0]![1];
    expect(payload).not.toHaveProperty('minFetchIntervalMinutes');
  });

  it('buildFullConfig() returns the merged type config without conversion keys (Req 9.1)', () => {
    const wrapper = mountShell();

    const build = (wrapper.vm as unknown as { buildFullConfig: () => Record<string, unknown> })
      .buildFullConfig;
    const config = build();
    // Merged type config is preserved.
    expect(config.text).toBe('hello');
    // No rendering-pipeline keys.
    expect(config).not.toHaveProperty('conversionMode');
    expect(config).not.toHaveProperty('thresholdValue');
  });
});
