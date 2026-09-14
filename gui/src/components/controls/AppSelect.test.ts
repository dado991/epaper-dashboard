import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import fc from 'fast-check';
import AppSelect from './AppSelect.vue';

interface Option<T extends string | number> {
  value: T;
  label: string;
}

const stringOptions: Option<string>[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'auto', label: 'Auto' },
];

const numberOptions: Option<number>[] = [
  { value: 12, label: '12 hours' },
  { value: 24, label: '24 hours' },
  { value: 72, label: '72 hours' },
];

describe('AppSelect', () => {
  it('renders a native <select> with one <option> per provided option', () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 'light', options: stringOptions },
    });
    const select = wrapper.find('select');
    expect(select.exists()).toBe(true);
    const options = wrapper.findAll('option');
    expect(options).toHaveLength(stringOptions.length);
    expect(options.map((o) => o.text())).toEqual(['Light', 'Dark', 'Auto']);
  });

  it('reflects modelValue as the selected option', () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 'dark', options: stringOptions },
    });
    expect((wrapper.find('select').element as HTMLSelectElement).value).toBe('dark');
  });

  it('emits update:modelValue with the string enum value on change', async () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 'light', options: stringOptions },
    });
    const select = wrapper.find('select');
    (select.element as HTMLSelectElement).value = 'auto';
    await select.trigger('change');
    const emitted = wrapper.emitted('update:modelValue');
    expect(emitted).toBeTruthy();
    expect(emitted?.[0]).toEqual(['auto']);
  });

  it('maps the raw string value back to a typed number (value contract preserved)', async () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 12, options: numberOptions },
    });
    const select = wrapper.find('select');
    (select.element as HTMLSelectElement).value = '72';
    await select.trigger('change');
    const emitted = wrapper.emitted('update:modelValue');
    expect(emitted?.[0]).toEqual([72]);
    // The emitted payload must be a number, not the raw string "72".
    expect(typeof emitted?.[0]?.[0]).toBe('number');
  });

  it('does not emit when the raw value matches no known option', async () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 'light', options: stringOptions },
    });
    const select = wrapper.find('select');
    (select.element as HTMLSelectElement).value = 'nonexistent';
    await select.trigger('change');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
  });

  it('disables the native select when disabled is set', () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 'light', options: stringOptions, disabled: true },
    });
    expect((wrapper.find('select').element as HTMLSelectElement).disabled).toBe(true);
  });

  it('passes dataTestid through to the native select', () => {
    const wrapper = mount(AppSelect, {
      props: { modelValue: 'light', options: stringOptions, dataTestid: 'theme-select' },
    });
    expect(wrapper.find('select').attributes('data-testid')).toBe('theme-select');
  });

  // Property 4: Control value contract round-trips.
  // Validates: Requirements 6.5, 7.3
  it('Property 4: selecting any option emits its typed value and binding it reflects as selected', () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), {
            minLength: 1,
            maxLength: 12,
          })
          .chain((values) =>
            fc.record({
              options: fc.constant(values.map((v, i) => ({ value: v, label: `Option ${i} ${v}` }))),
              chosenIndex: fc.integer({ min: 0, max: values.length - 1 }),
            }),
          ),
        ({ options, chosenIndex }) => {
          const chosen = options[chosenIndex]!;
          const wrapper = mount(AppSelect, {
            props: { modelValue: options[0]!.value, options },
          });

          // Emit contract: selecting the option emits exactly its typed value.
          const select = wrapper.find('select');
          (select.element as HTMLSelectElement).value = String(chosen.value);
          select.trigger('change');
          const emitted = wrapper.emitted('update:modelValue');
          expect(emitted?.[emitted.length - 1]).toEqual([chosen.value]);

          // Reflection contract: binding modelValue renders the matching option selected.
          const bound = mount(AppSelect, {
            props: { modelValue: chosen.value, options },
          });
          expect((bound.find('select').element as HTMLSelectElement).value).toBe(
            String(chosen.value),
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});
