import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { mount, type VueWrapper } from '@vue/test-utils';
import AppRadioGroup, { type RadioOption } from './AppRadioGroup.vue';

/**
 * Unit + property tests for AppRadioGroup (Task 5.5, design §4/§10).
 *
 * Covers the control value contract (emit + modelValue reflection), keyboard
 * navigation per the WAI-ARIA radiogroup pattern, disabled state, and ARIA
 * roles/states.
 *
 * Requirements: 8.1, 8.2, 6.5, 7.3.
 */

type Value = string | number;

function mountGroup(props: {
  modelValue: Value;
  options: RadioOption<Value>[];
  disabled?: boolean;
  dataTestid?: string;
  ariaLabel?: string;
}) {
  return mount(AppRadioGroup, { props });
}

const stringOptions: RadioOption<string>[] = [
  { value: 'none', label: 'None', description: 'No conversion' },
  { value: 'dither', label: 'Dither' },
  { value: 'threshold', label: 'Threshold' },
];

function lastEmit(wrapper: VueWrapper): Value | undefined {
  const events = wrapper.emitted('update:modelValue');
  if (!events || events.length === 0) {
    return undefined;
  }
  return events[events.length - 1]?.[0] as Value;
}

function card(wrapper: VueWrapper, value: Value) {
  return wrapper.get(`[data-testid="radio-option-${value}"]`);
}

describe('AppRadioGroup', () => {
  describe('ARIA roles and structure (Req 8.1, 8.2)', () => {
    it('exposes role=radiogroup and role=radio with aria-checked reflecting selection', () => {
      const wrapper = mountGroup({ modelValue: 'dither', options: stringOptions });

      expect(wrapper.get('[role="radiogroup"]').exists()).toBe(true);

      const radios = wrapper.findAll('[role="radio"]');
      expect(radios).toHaveLength(3);
      expect(card(wrapper, 'none').attributes('aria-checked')).toBe('false');
      expect(card(wrapper, 'dither').attributes('aria-checked')).toBe('true');
      expect(card(wrapper, 'threshold').attributes('aria-checked')).toBe('false');
    });

    it('renders per-option testids and visible descriptions', () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions });

      expect(card(wrapper, 'none').exists()).toBe(true);
      expect(wrapper.text()).toContain('No conversion');
    });

    it('passes through the group data-testid and aria-label', () => {
      const wrapper = mountGroup({
        modelValue: 'none',
        options: stringOptions,
        dataTestid: 'grayscale-method',
        ariaLabel: 'Grayscale conversion method',
      });

      const group = wrapper.get('[role="radiogroup"]');
      expect(group.attributes('data-testid')).toBe('grayscale-method');
      expect(group.attributes('aria-label')).toBe('Grayscale conversion method');
    });
  });

  describe('value emit + modelValue reflection (Property 4, Req 6.5, 7.3)', () => {
    it('emits update:modelValue with the clicked option value', async () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions });

      await card(wrapper, 'threshold').trigger('click');

      expect(lastEmit(wrapper)).toBe('threshold');
    });

    it('does not re-emit when the already-selected option is clicked', async () => {
      const wrapper = mountGroup({ modelValue: 'dither', options: stringOptions });

      await card(wrapper, 'dither').trigger('click');

      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });

    it('reflects modelValue changes as aria-checked', async () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions });

      await wrapper.setProps({ modelValue: 'threshold' });

      expect(card(wrapper, 'none').attributes('aria-checked')).toBe('false');
      expect(card(wrapper, 'threshold').attributes('aria-checked')).toBe('true');
    });

    /**
     * Property 4: Control value contract round-trips.
     * Validates: Requirements 6.5, 7.3.
     *
     * For any option set and any chosen option, selecting it emits
     * update:modelValue with a value of the correct type, and binding
     * modelValue renders the matching option as aria-checked.
     */
    it('round-trips the value contract for arbitrary option sets (Property 4)', async () => {
      // Model the real control contract: option values are distinct non-empty
      // enum strings or distinct integers (mirrors grayscale enums, numeric
      // choices). Degenerate collisions like `"" vs 0` or `0 vs -0` are not
      // part of the value space this control is used with.
      const uniqueOptions = fc
        .uniqueArray(fc.oneof(fc.string({ minLength: 1 }), fc.integer()), {
          minLength: 1,
          maxLength: 8,
          comparator: (a, b) => String(typeof a) + a === String(typeof b) + b,
        })
        .map((values) =>
          values.map<RadioOption<Value>>((value, i) => ({ value, label: `Option ${i}` })),
        );

      await fc.assert(
        fc.asyncProperty(
          uniqueOptions.chain((options) =>
            fc.record({
              options: fc.constant(options),
              index: fc.integer({ min: 0, max: options.length - 1 }),
            }),
          ),
          async ({ options, index }) => {
            const chosen = options[index]!.value;
            const wrapper = mountGroup({ modelValue: options[0]!.value, options });

            // Query by position rather than a testid CSS selector, since option
            // values may contain characters that are invalid in CSS selectors.
            const radios = wrapper.findAll('[role="radio"]');
            await radios[index]!.trigger('click');

            const emitted = lastEmit(wrapper);
            if (chosen === options[0]!.value) {
              // Selecting the already-selected first option emits nothing.
              expect(emitted).toBeUndefined();
            } else {
              expect(emitted).toBe(chosen);
              expect(typeof emitted).toBe(typeof chosen);
            }

            // Binding modelValue reflects the matching option as checked.
            // Values are unique, so exactly the option at `index` is checked.
            await wrapper.setProps({ modelValue: chosen });
            const after = wrapper.findAll('[role="radio"]');
            const checkedFlags = after.map((r) => r.attributes('aria-checked') === 'true');
            expect(checkedFlags.filter(Boolean)).toHaveLength(1);
            expect(checkedFlags[index]).toBe(true);
          },
        ),
        { numRuns: 100 },
      );
    });

    it('reflects a bound numeric modelValue as selected', () => {
      const numberOptions: RadioOption<number>[] = [
        { value: 1, label: 'One' },
        { value: 2, label: 'Two' },
      ];
      const wrapper = mountGroup({ modelValue: 2, options: numberOptions });

      expect(card(wrapper, 2).attributes('aria-checked')).toBe('true');
    });
  });

  describe('keyboard operation (Req 8.2)', () => {
    it('ArrowDown/ArrowRight selects the next option', async () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions });

      await card(wrapper, 'none').trigger('keydown', { key: 'ArrowDown' });
      expect(lastEmit(wrapper)).toBe('dither');
    });

    it('ArrowRight wraps from the last option to the first', async () => {
      const wrapper = mountGroup({ modelValue: 'threshold', options: stringOptions });

      await card(wrapper, 'threshold').trigger('keydown', { key: 'ArrowRight' });
      expect(lastEmit(wrapper)).toBe('none');
    });

    it('ArrowUp/ArrowLeft selects the previous option', async () => {
      const wrapper = mountGroup({ modelValue: 'dither', options: stringOptions });

      await card(wrapper, 'dither').trigger('keydown', { key: 'ArrowUp' });
      expect(lastEmit(wrapper)).toBe('none');
    });

    it('ArrowLeft wraps from the first option to the last', async () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions });

      await card(wrapper, 'none').trigger('keydown', { key: 'ArrowLeft' });
      expect(lastEmit(wrapper)).toBe('threshold');
    });

    it('Home selects the first option and End selects the last', async () => {
      const wrapper = mountGroup({ modelValue: 'dither', options: stringOptions });

      await card(wrapper, 'dither').trigger('keydown', { key: 'End' });
      expect(lastEmit(wrapper)).toBe('threshold');

      await card(wrapper, 'dither').trigger('keydown', { key: 'Home' });
      expect(lastEmit(wrapper)).toBe('none');
    });

    it('Space and Enter select the focused option', async () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions });

      await card(wrapper, 'threshold').trigger('keydown', { key: ' ' });
      expect(lastEmit(wrapper)).toBe('threshold');

      const wrapper2 = mountGroup({ modelValue: 'none', options: stringOptions });
      await card(wrapper2, 'dither').trigger('keydown', { key: 'Enter' });
      expect(lastEmit(wrapper2)).toBe('dither');
    });

    it('uses a roving tabindex so only the selected option is tabbable', () => {
      const wrapper = mountGroup({ modelValue: 'dither', options: stringOptions });

      expect(card(wrapper, 'none').attributes('tabindex')).toBe('-1');
      expect(card(wrapper, 'dither').attributes('tabindex')).toBe('0');
      expect(card(wrapper, 'threshold').attributes('tabindex')).toBe('-1');
    });
  });

  describe('disabled state (Req 8.2)', () => {
    it('marks the group aria-disabled and each radio disabled', () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions, disabled: true });

      expect(wrapper.get('[role="radiogroup"]').attributes('aria-disabled')).toBe('true');
      expect(card(wrapper, 'none').attributes('disabled')).toBeDefined();
    });

    it('does not emit on click or keyboard when disabled', async () => {
      const wrapper = mountGroup({ modelValue: 'none', options: stringOptions, disabled: true });

      await card(wrapper, 'threshold').trigger('click');
      await card(wrapper, 'threshold').trigger('keydown', { key: 'ArrowDown' });

      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });
  });
});
