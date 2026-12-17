import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import GoogleCalendarForm from './GoogleCalendarForm.vue';

interface FormVm {
  buildConfig: () => Record<string, unknown>;
}

function mountForm(initialConfig: Record<string, unknown> = {}) {
  return mount(GoogleCalendarForm, { props: { initialConfig, widgetId: 1 } });
}

describe('GoogleCalendarForm URL validation', () => {
  it('does not show an error before a save attempt', () => {
    const wrapper = mountForm({});
    expect(wrapper.find('[data-testid="widget-cfg-ics-url-error"]').exists()).toBe(false);
  });

  it('blocks save when the URL is empty', async () => {
    const wrapper = mountForm({});
    expect(() => (wrapper.vm as unknown as FormVm).buildConfig()).toThrow(/enter the private/i);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="widget-cfg-ics-url-error"]').exists()).toBe(true);
  });

  it('blocks save for text that is not a URL', async () => {
    const wrapper = mountForm({});
    await wrapper.get('[data-testid="widget-cfg-ics-url"]').setValue('not a url');
    expect(() => (wrapper.vm as unknown as FormVm).buildConfig()).toThrow(/not valid/i);
  });

  it('blocks save for a non-http scheme', async () => {
    const wrapper = mountForm({});
    await wrapper.get('[data-testid="widget-cfg-ics-url"]').setValue('ftp://example.com/a.ics');
    expect(() => (wrapper.vm as unknown as FormVm).buildConfig()).toThrow(/http/i);
  });

  it('accepts an https URL and trims it', async () => {
    const wrapper = mountForm({});
    await wrapper
      .get('[data-testid="widget-cfg-ics-url"]')
      .setValue('  https://example.com/cal.ics  ');
    const cfg = (wrapper.vm as unknown as FormVm).buildConfig();
    expect(cfg.icsUrl).toBe('https://example.com/cal.ics');
  });
});
