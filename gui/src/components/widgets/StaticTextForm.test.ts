import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import StaticTextForm from './StaticTextForm.vue';

interface FormVm {
  buildConfig: () => Record<string, unknown>;
}

function mountForm(initialConfig: Record<string, unknown> = {}) {
  return mount(StaticTextForm, { props: { initialConfig, widgetId: 1 } });
}

describe('StaticTextForm validation', () => {
  it('does not show an error before a save attempt', () => {
    const wrapper = mountForm({});
    expect(wrapper.find('[data-testid="widget-cfg-text-error"]').exists()).toBe(false);
  });

  it('blocks save when the text is empty or only spaces', async () => {
    const wrapper = mountForm({});
    await wrapper.get('[data-testid="widget-cfg-text"]').setValue('   ');
    expect(() => (wrapper.vm as unknown as FormVm).buildConfig()).toThrow(/enter the text/i);
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="widget-cfg-text-error"]').text()).toMatch(/enter the text/i);
  });

  it('builds the config and clears the error once text is entered', async () => {
    const wrapper = mountForm({});
    expect(() => (wrapper.vm as unknown as FormVm).buildConfig()).toThrow();
    await wrapper.get('[data-testid="widget-cfg-text"]').setValue('Hello');
    const cfg = (wrapper.vm as unknown as FormVm).buildConfig();
    expect(cfg.text).toBe('Hello');
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="widget-cfg-text-error"]').exists()).toBe(false);
  });
});
