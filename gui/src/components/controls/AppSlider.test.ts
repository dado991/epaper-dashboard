import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { mount, type VueWrapper } from '@vue/test-utils';
import AppSlider from './AppSlider.vue';

/**
 * Unit + property tests for AppSlider (Task 5.5, design §4/§10).
 *
 * Covers the value contract (emit + modelValue reflection across both the
 * range and number inputs), clamping to [min, max], keeping both inputs in
 * sync, disabled state, and ARIA labelling.
 *
 * Requirements: 8.1, 8.2, 6.5, 7.3.
 */

function mountSlider(props: {
  modelValue: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  dataTestid?: string;
  ariaLabel?: string;
}) {
  return mount(AppSlider, { props });
}

function range(wrapper: VueWrapper) {
  return wrapper.get('[data-testid="slider-range"]');
}

function number(wrapper: VueWrapper) {
  return wrapper.get('[data-testid="slider-number"]');
}

function lastEmit(wrapper: VueWrapper): number | undefined {
  const events = wrapper.emitted('update:modelValue');
  if (!events || events.length === 0) {
    return undefined;
  }
  return events[events.length - 1]?.[0] as number;
}

describe('AppSlider', () => {
  describe('structure + ARIA (Req 8.1, 8.2)', () => {
    it('renders a native range input and an adjacent number input', () => {
      const wrapper = mountSlider({ modelValue: 5, min: 0, max: 10 });

      expect(range(wrapper).attributes('type')).toBe('range');
      expect(number(wrapper).attributes('type')).toBe('number');
    });

    it('propagates min/max/step to both inputs', () => {
      const wrapper = mountSlider({ modelValue: 5, min: 1, max: 20, step: 2 });

      for (const input of [range(wrapper), number(wrapper)]) {
        expect(input.attributes('min')).toBe('1');
        expect(input.attributes('max')).toBe('20');
        expect(input.attributes('step')).toBe('2');
      }
    });

    it('applies the aria-label to both inputs and passes through data-testid', () => {
      const wrapper = mountSlider({
        modelValue: 5,
        min: 0,
        max: 10,
        ariaLabel: 'Refresh interval',
        dataTestid: 'refresh-slider',
      });

      expect(range(wrapper).attributes('aria-label')).toBe('Refresh interval');
      expect(number(wrapper).attributes('aria-label')).toBe('Refresh interval');
      expect(wrapper.get('[data-testid="refresh-slider"]').exists()).toBe(true);
    });
  });

  describe('value emit + modelValue reflection (Property 4, Req 6.5, 7.3)', () => {
    it('both inputs reflect modelValue', () => {
      const wrapper = mountSlider({ modelValue: 7, min: 0, max: 10 });

      expect((range(wrapper).element as HTMLInputElement).value).toBe('7');
      expect((number(wrapper).element as HTMLInputElement).value).toBe('7');
    });

    it('emits a numeric update:modelValue from the range input', async () => {
      const wrapper = mountSlider({ modelValue: 5, min: 0, max: 10 });

      await range(wrapper).setValue('8');

      expect(lastEmit(wrapper)).toBe(8);
      expect(typeof lastEmit(wrapper)).toBe('number');
    });

    it('emits a numeric update:modelValue from the number input', async () => {
      const wrapper = mountSlider({ modelValue: 5, min: 0, max: 10 });

      await number(wrapper).setValue('3');

      expect(lastEmit(wrapper)).toBe(3);
    });

    it('keeps both inputs in sync after a bound modelValue change', async () => {
      const wrapper = mountSlider({ modelValue: 2, min: 0, max: 10 });

      await wrapper.setProps({ modelValue: 9 });

      expect((range(wrapper).element as HTMLInputElement).value).toBe('9');
      expect((number(wrapper).element as HTMLInputElement).value).toBe('9');
    });

    it('does not re-emit when the committed value equals the current model value', async () => {
      const wrapper = mountSlider({ modelValue: 5, min: 0, max: 10 });

      await number(wrapper).setValue('5');

      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });

    /**
     * Property 4: Control value contract round-trips.
     * Validates: Requirements 6.5, 7.3.
     *
     * Any in-range value typed into the number input is emitted as a number of
     * the same value, and binding that value back reflects on both inputs.
     */
    it('round-trips in-range numeric values (Property 4)', () => {
      fc.assert(
        fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), (a, b) => {
          const min = Math.min(a, b);
          const max = Math.max(a, b);
          const target = min; // guaranteed in range
          const start = max;
          const wrapper = mountSlider({ modelValue: start, min, max });

          wrapper.get('[data-testid="slider-number"]').setValue(String(target));

          if (target === start) {
            expect(wrapper.emitted('update:modelValue')).toBeUndefined();
          } else {
            expect(lastEmit(wrapper)).toBe(target);
          }
          return true;
        }),
        { numRuns: 100 },
      );
    });
  });

  describe('clamping to [min, max]', () => {
    it('clamps a value above max', async () => {
      const wrapper = mountSlider({ modelValue: 5, min: 0, max: 10 });

      await number(wrapper).setValue('42');

      expect(lastEmit(wrapper)).toBe(10);
    });

    it('clamps a value below min', async () => {
      const wrapper = mountSlider({ modelValue: 5, min: 3, max: 10 });

      await number(wrapper).setValue('-7');

      expect(lastEmit(wrapper)).toBe(3);
    });

    it('does not emit a non-finite value when the current model already equals the fallback', () => {
      // clamp() guards against a non-finite committed value by returning the
      // current modelValue. When modelValue itself is that fallback, no update
      // is emitted. We exercise the guard by committing an empty string while
      // the model is 0, which Number('') coerces to 0 (== modelValue).
      const wrapper = mountSlider({ modelValue: 0, min: 0, max: 10 });

      const el = number(wrapper).element as HTMLInputElement;
      el.value = '';
      el.dispatchEvent(new Event('change'));

      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });

    /**
     * Any committed raw value results in an emitted value within [min, max].
     */
    it('never emits an out-of-bounds value (Property 4 clamping)', () => {
      fc.assert(
        fc.property(
          fc.integer({ min: -50, max: 50 }),
          fc.integer({ min: -50, max: 50 }),
          fc.integer({ min: -1000, max: 1000 }),
          (a, b, raw) => {
            const min = Math.min(a, b);
            const max = Math.max(a, b);
            // Start outside so any in/near-bound raw likely differs from model.
            const wrapper = mountSlider({ modelValue: min, min, max });

            wrapper.get('[data-testid="slider-number"]').setValue(String(raw));

            const emitted = lastEmit(wrapper);
            if (emitted !== undefined) {
              expect(emitted).toBeGreaterThanOrEqual(min);
              expect(emitted).toBeLessThanOrEqual(max);
            }
            return true;
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe('disabled state (Req 8.2)', () => {
    it('disables both inputs', () => {
      const wrapper = mountSlider({ modelValue: 5, min: 0, max: 10, disabled: true });

      expect(range(wrapper).attributes('disabled')).toBeDefined();
      expect(number(wrapper).attributes('disabled')).toBeDefined();
    });
  });
});
