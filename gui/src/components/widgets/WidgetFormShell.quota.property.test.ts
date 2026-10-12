import { describe, it, expect, vi, beforeEach } from 'vitest';
import fc from 'fast-check';
import { mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import WidgetFormShell from './WidgetFormShell.vue';

/**
 * Property-based coverage for the WidgetFormShell quota warning math — Task 2.8
 * (Req 3.7).
 *
 * The focused test in `WidgetFormShell.test.ts` pins a single interval (60 min
 * → 24 calls/day). This file asserts the universal relationship across the
 * whole slider range: for any remote widget with `dailyQuota = true`,
 *   - a non-zero interval of m minutes shows `≈ floor(1440 / m) calls/day`;
 *   - 0 ("No limit") shows the "fetches on every render" wording;
 * and the warning is only ever shown for remote widgets whose dailyQuota is true
 * (never for static/computed, never when dailyQuota is false).
 *
 * `../../api` (updateWidget, ApiError) and vue-router are mocked so the mount is
 * backend-free. A stub type-form satisfies the scoped slot contract.
 */

const updateWidgetMock = vi.fn();

vi.mock('../../api', () => {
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

const StubTypeForm = defineComponent({
  name: 'StubTypeForm',
  setup(_, { expose }) {
    expose({ buildConfig: () => ({ provider: 'openweathermap' }) });
    return () => h('div', { 'data-testid': 'stub-type-form' });
  },
});

function mountShell(overrides: Record<string, unknown> = {}) {
  return mount(WidgetFormShell, {
    props: {
      widgetId: 1,
      widgetType: 'weather',
      initialName: 'W',
      initialMinFetchIntervalMinutes: 60,
      initialConversionMode: 'dither',
      initialThresholdValue: 128,
      dataSource: 'remote' as const,
      dailyQuota: true,
      ...overrides,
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
}

/** Drive the fetch-interval AppSlider via its bound native number input. */
async function setInterval(wrapper: VueWrapper, value: number): Promise<void> {
  const slider = wrapper.get('[data-testid="widget-refresh"]');
  const number = slider.get('[data-testid="slider-number"]');
  await number.setValue(String(value));
  await number.trigger('change');
}

describe('WidgetFormShell quota warning math (property, Req 3.7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateWidgetMock.mockResolvedValue(undefined);
  });

  it('shows ≈ floor(1440 / minutes) calls/day for every non-zero interval', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1440 }), async (minutes) => {
        const wrapper = mountShell({ initialMinFetchIntervalMinutes: 60 });
        try {
          await setInterval(wrapper, minutes);
          const warning = wrapper.get('[data-testid="widget-quota-warning"]');
          const expected = Math.floor(1440 / minutes);
          expect(warning.text()).toContain(`${expected} calls/day`);
          // Never claims it fetches every render while a positive floor is set.
          expect(warning.text()).not.toContain('fetches on every render');
        } finally {
          wrapper.unmount();
        }
      }),
      { numRuns: 60 },
    );
  });

  it('at 0 ("No limit") states it fetches on every render, with no calls/day figure', async () => {
    const wrapper = mountShell({ initialMinFetchIntervalMinutes: 30 });
    await setInterval(wrapper, 0);
    const warning = wrapper.get('[data-testid="widget-quota-warning"]');
    expect(warning.text()).toContain('fetches on every render');
    expect(warning.text()).not.toContain('calls/day');
    wrapper.unmount();
  });

  it('is shown only for remote widgets whose dailyQuota is true', () => {
    fc.assert(
      fc.property(
        fc.record({
          dataSource: fc.constantFrom('static', 'computed', 'remote'),
          dailyQuota: fc.boolean(),
          widgetType: fc.constantFrom('weather', 'finance', 'datetime', 'static_text'),
        }),
        ({ dataSource, dailyQuota, widgetType }) => {
          const wrapper = mountShell({ dataSource, dailyQuota, widgetType });
          try {
            const shown = wrapper.find('[data-testid="widget-quota-warning"]').exists();
            // The warning appears iff the widget is remote AND dailyQuota is true.
            expect(shown).toBe(dataSource === 'remote' && dailyQuota === true);
          } finally {
            wrapper.unmount();
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
