import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import TypographyControls, {
  type TypographyConfig,
} from './TypographyControls.vue';

/**
 * Component tests for the shared TypographyControls editor.
 *
 * The component is a v-model control: it takes a TypographyConfig via
 * modelValue and emits update:modelValue with the merged config on every
 * change. To exercise it the way consumers use it, we mount it inside a tiny
 * host that owns the model ref and feeds updates back in, then assert on the
 * host's current config after interacting with the inputs.
 */

interface Host {
  config: TypographyConfig;
}

function mountControl(initial: TypographyConfig = {}) {
  const Host = defineComponent({
    setup() {
      const config = ref<TypographyConfig>({ ...initial });
      return { config };
    },
    render() {
      return h(TypographyControls, {
        modelValue: this.config,
        'onUpdate:modelValue': (v: TypographyConfig) => {
          this.config = v;
        },
      });
    },
  });

  const wrapper = mount(Host);
  const host = wrapper.vm as unknown as Host;
  return { wrapper, host };
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

describe('TypographyControls', () => {
  describe('defaults and pre-population', () => {
    it('renders defaults when modelValue is empty', () => {
      const { wrapper } = mountControl({});

      expect(
        (get(wrapper, 'typo-font-family').element as HTMLSelectElement).value,
      ).toBe('System Default');
      expect(
        (get(wrapper, 'typo-font-size').element as HTMLInputElement).value,
      ).toBe('16');
      expect(
        (get(wrapper, 'typo-font-weight').element as HTMLSelectElement).value,
      ).toBe('normal');
      expect(
        (get(wrapper, 'typo-text-align').element as HTMLSelectElement).value,
      ).toBe('left');
      expect(
        (get(wrapper, 'typo-text-color').element as HTMLInputElement).value,
      ).toBe('#000000');
    });

    it('reflects the provided modelValue', () => {
      const { wrapper } = mountControl({
        fontFamily: 'Inter',
        fontSize: 42,
        fontWeight: 'bold',
        textAlign: 'center',
        textColor: '#ff0000',
      });

      expect(
        (get(wrapper, 'typo-font-family').element as HTMLSelectElement).value,
      ).toBe('Inter');
      expect(
        (get(wrapper, 'typo-font-size').element as HTMLInputElement).value,
      ).toBe('42');
      expect(
        (get(wrapper, 'typo-font-weight').element as HTMLSelectElement).value,
      ).toBe('bold');
      expect(
        (get(wrapper, 'typo-text-align').element as HTMLSelectElement).value,
      ).toBe('center');
      expect(
        (get(wrapper, 'typo-text-color-hex').element as HTMLInputElement).value,
      ).toBe('#ff0000');
    });
  });

  describe('emitting changes (v-model contract)', () => {
    it('merges each field change into the config without dropping others', async () => {
      const { wrapper, host } = mountControl({ textColor: '#123456' });

      await get(wrapper, 'typo-font-family').setValue('Bitter');
      expect(host.config).toMatchObject({
        fontFamily: 'Bitter',
        textColor: '#123456',
      });

      await get(wrapper, 'typo-font-weight').setValue('bold');
      await get(wrapper, 'typo-text-align').setValue('right');

      expect(host.config).toMatchObject({
        fontFamily: 'Bitter',
        fontWeight: 'bold',
        textAlign: 'right',
        textColor: '#123456',
      });
    });
  });

  describe('font size validation', () => {
    it('clamps values above the maximum', async () => {
      const { wrapper, host } = mountControl({});
      await get(wrapper, 'typo-font-size').setValue('999');
      expect(host.config.fontSize).toBe(120);
    });

    it('clamps values below the minimum', async () => {
      const { wrapper, host } = mountControl({});
      await get(wrapper, 'typo-font-size').setValue('3');
      expect(host.config.fontSize).toBe(12);
    });

    it('rounds fractional values', async () => {
      const { wrapper, host } = mountControl({});
      await get(wrapper, 'typo-font-size').setValue('20.7');
      expect(host.config.fontSize).toBe(21);
    });

    it('falls back to the default when the field is cleared (NaN)', async () => {
      const { wrapper, host } = mountControl({ fontSize: 40 });
      await get(wrapper, 'typo-font-size').setValue('');
      expect(host.config.fontSize).toBe(16);
    });
  });

  describe('hex color validation', () => {
    it('does not emit while the typed hex is invalid', async () => {
      const { wrapper, host } = mountControl({ textColor: '#000000' });

      await get(wrapper, 'typo-text-color-hex').setValue('#12');
      // model unchanged, but the draft still shows what the user typed
      expect(host.config.textColor).toBe('#000000');
      expect(
        (get(wrapper, 'typo-text-color-hex').element as HTMLInputElement).value,
      ).toBe('#12');
      // and the field is flagged invalid
      expect(get(wrapper, 'typo-text-color-hex').classes()).toContain('invalid');
    });

    it('emits once the typed hex becomes valid', async () => {
      const { wrapper, host } = mountControl({ textColor: '#000000' });

      await get(wrapper, 'typo-text-color-hex').setValue('#abcdef');
      expect(host.config.textColor).toBe('#abcdef');
      expect(get(wrapper, 'typo-text-color-hex').classes()).not.toContain(
        'invalid',
      );
    });

    it('keeps the color picker in sync with a valid hex entry', async () => {
      const { wrapper } = mountControl({ textColor: '#000000' });

      await get(wrapper, 'typo-text-color-hex').setValue('#ff8800');
      expect(
        (get(wrapper, 'typo-text-color').element as HTMLInputElement).value,
      ).toBe('#ff8800');
    });

    it('updates the hex draft when the color picker changes', async () => {
      const { wrapper, host } = mountControl({ textColor: '#000000' });

      await get(wrapper, 'typo-text-color').setValue('#00ff00');
      expect(host.config.textColor).toBe('#00ff00');
      expect(
        (get(wrapper, 'typo-text-color-hex').element as HTMLInputElement).value,
      ).toBe('#00ff00');
    });
  });
});
