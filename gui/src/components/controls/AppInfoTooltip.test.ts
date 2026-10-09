import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import AppInfoTooltip from './AppInfoTooltip.vue';

function mountTooltip(props: { text?: string; label?: string; dataTestid?: string } = {}): {
  wrapper: VueWrapper;
  trigger: () => ReturnType<VueWrapper['get']>;
} {
  const wrapper = mount(AppInfoTooltip, { props, attachTo: document.body });
  return {
    wrapper,
    trigger: () => wrapper.get('button'),
  };
}

describe('AppInfoTooltip', () => {
  describe('trigger affordance', () => {
    it('renders a button carrying the accessible label', () => {
      const { trigger } = mountTooltip({ label: 'What this does' });
      const btn = trigger();
      expect(btn.element.tagName).toBe('BUTTON');
      expect(btn.attributes('aria-label')).toBe('What this does');
    });

    it('falls back to a default accessible label', () => {
      const { trigger } = mountTooltip();
      expect(trigger().attributes('aria-label')).toBe('More information');
    });

    it('passes through data-testid', () => {
      const { wrapper } = mountTooltip({ dataTestid: 'orient-info' });
      expect(wrapper.find('[data-testid="orient-info"]').exists()).toBe(true);
    });
  });

  describe('hint visibility — mouse', () => {
    it('is hidden until hovered or focused', () => {
      const { wrapper } = mountTooltip({ text: 'Hint text' });
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });

    it('shows the hint on hover and hides it on mouse leave', async () => {
      const { wrapper } = mountTooltip({ text: 'Hint text' });
      await wrapper.get('.info-tooltip').trigger('mouseenter');
      const bubble = wrapper.find('[role="tooltip"]');
      expect(bubble.exists()).toBe(true);
      expect(bubble.text()).toBe('Hint text');

      await wrapper.get('.info-tooltip').trigger('mouseleave');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });
  });

  describe('hint visibility — keyboard', () => {
    it('shows the hint on focus and hides it on blur', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Keyboard hint' });
      await trigger().trigger('focus');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);

      await trigger().trigger('blur');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });

    it('dismisses an open hint on Escape', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Hint' });
      await trigger().trigger('focus');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);

      await trigger().trigger('keydown', { key: 'Escape' });
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });

    it('toggles on Enter/Space activation', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Hint' });
      await trigger().trigger('keydown', { key: 'Enter' });
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);
      await trigger().trigger('keydown', { key: ' ' });
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });
  });

  describe('hint visibility — touch / tap', () => {
    it('toggles open and closed on tap (click)', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Tap hint' });
      await trigger().trigger('click');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);

      await trigger().trigger('click');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });

    it('keeps a tapped-open hint open on mouse leave (not hover-managed)', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Pinned' });
      await trigger().trigger('click');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);

      // A mouseleave (e.g. synthesized on hybrid devices) must NOT close a
      // tap-pinned hint.
      await wrapper.get('.info-tooltip').trigger('mouseleave');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);
    });

    it('dismisses a tapped-open hint when tapping outside', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Outside' });
      await trigger().trigger('click');
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(true);

      // Simulate a pointerdown elsewhere in the document.
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[role="tooltip"]').exists()).toBe(false);
    });
  });

  describe('ARIA wiring', () => {
    it('links the trigger to the hint via aria-describedby only while open', async () => {
      const { wrapper, trigger } = mountTooltip({ text: 'Described hint' });
      expect(trigger().attributes('aria-describedby')).toBeUndefined();
      expect(trigger().attributes('aria-expanded')).toBe('false');

      await trigger().trigger('focus');
      const bubbleId = wrapper.get('[role="tooltip"]').attributes('id');
      expect(bubbleId).toBeTruthy();
      expect(trigger().attributes('aria-describedby')).toBe(bubbleId);
      expect(trigger().attributes('aria-expanded')).toBe('true');
    });
  });

  describe('slot content', () => {
    it('renders default-slot content in place of the text prop', async () => {
      const wrapper = mount(AppInfoTooltip, {
        props: { text: 'ignored' },
        slots: { default: '<strong class="rich">Rich hint</strong>' },
      });
      await wrapper.get('.info-tooltip').trigger('mouseenter');
      const bubble = wrapper.get('[role="tooltip"]');
      expect(bubble.find('.rich').exists()).toBe(true);
      expect(bubble.text()).toBe('Rich hint');
    });
  });
});
