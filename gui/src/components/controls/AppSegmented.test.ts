import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import AppSegmented, { type SegmentedOption } from './AppSegmented.vue';

type Value = string | number;

const stringOptions: SegmentedOption<string>[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'auto', label: 'Auto' },
];

function mountSegmented<T extends Value>(props: {
  modelValue: T;
  options: SegmentedOption<T>[];
  disabled?: boolean;
  dataTestid?: string;
  ariaLabel?: string;
}): VueWrapper {
  return mount(AppSegmented, { props });
}

describe('AppSegmented', () => {
  describe('ARIA roles and states', () => {
    it('renders a radiogroup containing one radio per option', () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      const group = wrapper.find('[role="radiogroup"]');
      expect(group.exists()).toBe(true);
      const radios = wrapper.findAll('[role="radio"]');
      expect(radios).toHaveLength(stringOptions.length);
    });

    it('marks only the selected option with aria-checked="true"', () => {
      const wrapper = mountSegmented({ modelValue: 'dark', options: stringOptions });
      const radios = wrapper.findAll('[role="radio"]');
      expect(radios[0]?.attributes('aria-checked')).toBe('false');
      expect(radios[1]?.attributes('aria-checked')).toBe('true');
      expect(radios[2]?.attributes('aria-checked')).toBe('false');
    });

    it('applies a roving tabindex so only the selected option is tabbable', () => {
      const wrapper = mountSegmented({ modelValue: 'auto', options: stringOptions });
      const radios = wrapper.findAll('[role="radio"]');
      expect(radios[0]?.attributes('tabindex')).toBe('-1');
      expect(radios[1]?.attributes('tabindex')).toBe('-1');
      expect(radios[2]?.attributes('tabindex')).toBe('0');
    });

    it('makes the first option tabbable when nothing is selected', () => {
      const wrapper = mountSegmented({ modelValue: 'none', options: stringOptions });
      const radios = wrapper.findAll('[role="radio"]');
      expect(radios[0]?.attributes('tabindex')).toBe('0');
      expect(radios[1]?.attributes('tabindex')).toBe('-1');
    });

    it('exposes the aria-label on the radiogroup', () => {
      const wrapper = mountSegmented({
        modelValue: 'light',
        options: stringOptions,
        ariaLabel: 'Theme',
      });
      expect(wrapper.find('[role="radiogroup"]').attributes('aria-label')).toBe('Theme');
    });

    it('passes through data-testid', () => {
      const wrapper = mountSegmented({
        modelValue: 'light',
        options: stringOptions,
        dataTestid: 'theme-control',
      });
      expect(wrapper.find('[data-testid="theme-control"]').exists()).toBe(true);
    });
  });

  describe('value emit + modelValue reflection', () => {
    it('emits update:modelValue with the clicked option value', async () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[1]?.trigger('click');
      const emitted = wrapper.emitted('update:modelValue');
      expect(emitted).toBeTruthy();
      expect(emitted?.[0]).toEqual(['dark']);
    });

    it('does not emit when the already-selected option is clicked', async () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[0]?.trigger('click');
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });

    it('reflects a changed modelValue as the newly selected option', async () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper.setProps({ modelValue: 'auto' });
      const radios = wrapper.findAll('[role="radio"]');
      expect(radios[0]?.attributes('aria-checked')).toBe('false');
      expect(radios[2]?.attributes('aria-checked')).toBe('true');
    });
  });

  describe('keyboard operation', () => {
    it('ArrowRight moves selection to the next option', async () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[0]?.trigger('keydown', { key: 'ArrowRight' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['dark']);
    });

    it('ArrowLeft wraps from the first option to the last', async () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[0]?.trigger('keydown', { key: 'ArrowLeft' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['auto']);
    });

    it('ArrowDown/ArrowUp behave like ArrowRight/ArrowLeft', async () => {
      const wrapper = mountSegmented({ modelValue: 'dark', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[1]?.trigger('keydown', { key: 'ArrowDown' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['auto']);
      await wrapper.findAll('[role="radio"]')[1]?.trigger('keydown', { key: 'ArrowUp' });
      expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['light']);
    });

    it('Home selects the first option and End selects the last', async () => {
      const wrapper = mountSegmented({ modelValue: 'dark', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[1]?.trigger('keydown', { key: 'End' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['auto']);
      await wrapper.findAll('[role="radio"]')[1]?.trigger('keydown', { key: 'Home' });
      expect(wrapper.emitted('update:modelValue')?.[1]).toEqual(['light']);
    });

    it('Space and Enter select the focused option', async () => {
      const wrapper = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper.findAll('[role="radio"]')[2]?.trigger('keydown', { key: ' ' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['auto']);

      const wrapper2 = mountSegmented({ modelValue: 'light', options: stringOptions });
      await wrapper2.findAll('[role="radio"]')[1]?.trigger('keydown', { key: 'Enter' });
      expect(wrapper2.emitted('update:modelValue')?.[0]).toEqual(['dark']);
    });
  });

  describe('disabled state', () => {
    it('marks the radiogroup aria-disabled and disables every option', () => {
      const wrapper = mountSegmented({
        modelValue: 'light',
        options: stringOptions,
        disabled: true,
      });
      expect(wrapper.find('[role="radiogroup"]').attributes('aria-disabled')).toBe('true');
      for (const radio of wrapper.findAll('[role="radio"]')) {
        expect((radio.element as HTMLButtonElement).disabled).toBe(true);
      }
    });

    it('does not emit on click when disabled', async () => {
      const wrapper = mountSegmented({
        modelValue: 'light',
        options: stringOptions,
        disabled: true,
      });
      await wrapper.findAll('[role="radio"]')[1]?.trigger('click');
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });

    it('does not emit on keyboard interaction when disabled', async () => {
      const wrapper = mountSegmented({
        modelValue: 'light',
        options: stringOptions,
        disabled: true,
      });
      await wrapper.findAll('[role="radio"]')[0]?.trigger('keydown', { key: 'ArrowRight' });
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });
  });

  describe('Property 4: Control value contract round-trips (Validates: Requirements 6.5, 7.3)', () => {
    it('emits the correctly-typed value for the chosen option and reflects binding as selected', () => {
      // Arbitrary of distinct-valued option sets over string|number, plus a chosen index.
      const scenario = fc
        .uniqueArray(fc.oneof(fc.string(), fc.integer()), {
          minLength: 1,
          maxLength: 8,
          selector: (v) => String(v) + typeof v,
        })
        .chain((values) =>
          fc.record({
            values: fc.constant(values),
            chosen: fc.integer({ min: 0, max: values.length - 1 }),
          }),
        );

      fc.assert(
        fc.property(scenario, ({ values, chosen }) => {
          const options: SegmentedOption<Value>[] = values.map((value, i) => ({
            value,
            label: `opt-${i}`,
          }));
          // Start selection on a different option so a click always emits.
          const initialIndex = chosen === 0 ? values.length - 1 : 0;
          const wrapper = mountSegmented({
            modelValue: values[initialIndex] as Value,
            options,
          });

          const radios = wrapper.findAll('[role="radio"]');
          radios[chosen]?.trigger('click');

          const emitted = wrapper.emitted('update:modelValue');
          if (initialIndex === chosen) {
            // Same value chosen (only possible when a duplicate-by-value doesn't
            // exist because values are unique) — should be a no-op.
            expect(emitted).toBeUndefined();
          } else {
            expect(emitted).toBeTruthy();
            const emittedValue = emitted?.[0]?.[0];
            // Correct value AND correct type preserved (no string/number coercion).
            expect(emittedValue).toBe(values[chosen]);
            expect(typeof emittedValue).toBe(typeof values[chosen]);
          }

          wrapper.unmount();

          // Reflection: binding modelValue renders the matching option as selected.
          const bound = mountSegmented({ modelValue: values[chosen] as Value, options });
          const boundRadios = bound.findAll('[role="radio"]');
          boundRadios.forEach((radio, i) => {
            expect(radio.attributes('aria-checked')).toBe(i === chosen ? 'true' : 'false');
          });
          bound.unmount();
        }),
        { numRuns: 100 },
      );
    });
  });

  it('supports numeric option values end to end', async () => {
    const numericOptions: SegmentedOption<number>[] = [
      { value: 12, label: '12h' },
      { value: 24, label: '24h' },
      { value: 72, label: '72h' },
    ];
    const wrapper = mountSegmented({ modelValue: 12, options: numericOptions });
    await wrapper.findAll('[role="radio"]')[1]?.trigger('click');
    const emitted = wrapper.emitted('update:modelValue');
    expect(emitted?.[0]).toEqual([24]);
    expect(typeof emitted?.[0]?.[0]).toBe('number');
  });
});
