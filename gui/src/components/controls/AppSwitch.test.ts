import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import AppSwitch from './AppSwitch.vue';

function mountSwitch(props: {
  modelValue: boolean;
  disabled?: boolean;
  label?: string;
  dataTestid?: string;
}): VueWrapper {
  return mount(AppSwitch, { props });
}

describe('AppSwitch', () => {
  describe('ARIA roles and states', () => {
    it('renders a button with role="switch"', () => {
      const wrapper = mountSwitch({ modelValue: false });
      const btn = wrapper.find('[role="switch"]');
      expect(btn.exists()).toBe(true);
      expect(btn.element.tagName).toBe('BUTTON');
    });

    it('reflects modelValue via aria-checked', () => {
      expect(
        mountSwitch({ modelValue: false }).find('[role="switch"]').attributes('aria-checked'),
      ).toBe('false');
      expect(
        mountSwitch({ modelValue: true }).find('[role="switch"]').attributes('aria-checked'),
      ).toBe('true');
    });

    it('renders the label and exposes it as aria-label', () => {
      const wrapper = mountSwitch({ modelValue: false, label: 'Transparent background' });
      expect(wrapper.find('[role="switch"]').attributes('aria-label')).toBe(
        'Transparent background',
      );
      expect(wrapper.text()).toContain('Transparent background');
    });

    it('passes through data-testid', () => {
      const wrapper = mountSwitch({ modelValue: false, dataTestid: 'bg-switch' });
      expect(wrapper.find('[data-testid="bg-switch"]').exists()).toBe(true);
    });
  });

  describe('value emit + modelValue reflection', () => {
    it('emits the toggled boolean on click', async () => {
      const wrapper = mountSwitch({ modelValue: false });
      await wrapper.find('[role="switch"]').trigger('click');
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([true]);
    });

    it('emits false when toggled off', async () => {
      const wrapper = mountSwitch({ modelValue: true });
      await wrapper.find('[role="switch"]').trigger('click');
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([false]);
    });

    it('reflects an updated modelValue in aria-checked', async () => {
      const wrapper = mountSwitch({ modelValue: false });
      await wrapper.setProps({ modelValue: true });
      expect(wrapper.find('[role="switch"]').attributes('aria-checked')).toBe('true');
    });
  });

  describe('keyboard operation', () => {
    it('toggles on Space', async () => {
      const wrapper = mountSwitch({ modelValue: false });
      await wrapper.find('[role="switch"]').trigger('keydown', { key: ' ' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([true]);
    });

    it('toggles on Enter', async () => {
      const wrapper = mountSwitch({ modelValue: true });
      await wrapper.find('[role="switch"]').trigger('keydown', { key: 'Enter' });
      expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([false]);
    });

    it('ignores unrelated keys', async () => {
      const wrapper = mountSwitch({ modelValue: false });
      await wrapper.find('[role="switch"]').trigger('keydown', { key: 'a' });
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });
  });

  describe('disabled state', () => {
    it('sets the native disabled attribute', () => {
      const wrapper = mountSwitch({ modelValue: false, disabled: true });
      expect((wrapper.find('[role="switch"]').element as HTMLButtonElement).disabled).toBe(true);
    });

    it('does not emit on click when disabled', async () => {
      const wrapper = mountSwitch({ modelValue: false, disabled: true });
      await wrapper.find('[role="switch"]').trigger('click');
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });

    it('does not emit on keyboard when disabled', async () => {
      const wrapper = mountSwitch({ modelValue: false, disabled: true });
      await wrapper.find('[role="switch"]').trigger('keydown', { key: ' ' });
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });
  });

  describe('Property 4: Control value contract round-trips (Validates: Requirements 6.5, 7.3)', () => {
    it('toggling emits the negated boolean and binding reflects state', () => {
      fc.assert(
        fc.property(fc.boolean(), (initial) => {
          const wrapper = mountSwitch({ modelValue: initial });

          // Reflection: aria-checked matches the bound boolean.
          expect(wrapper.find('[role="switch"]').attributes('aria-checked')).toBe(String(initial));

          // Contract: activating emits a boolean that is the negation of the bound value.
          wrapper.find('[role="switch"]').trigger('click');
          const emitted = wrapper.emitted('update:modelValue');
          expect(emitted).toBeTruthy();
          const value = emitted?.[0]?.[0];
          expect(typeof value).toBe('boolean');
          expect(value).toBe(!initial);

          wrapper.unmount();
        }),
        { numRuns: 100 },
      );
    });
  });
});
