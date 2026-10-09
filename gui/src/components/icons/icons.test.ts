import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import {
  IconSun,
  IconMoon,
  IconLandscape,
  IconPortrait,
  IconChevron,
  IconCheck,
  IconClose,
  IconSearch,
  IconPlus,
  IconMinus,
  IconInfo,
} from './index';

const icons = {
  IconSun,
  IconMoon,
  IconLandscape,
  IconPortrait,
  IconChevron,
  IconCheck,
  IconClose,
  IconSearch,
  IconPlus,
  IconMinus,
  IconInfo,
} as const;

describe('inline SVG icon set', () => {
  it('exports every icon required by the design and controls', () => {
    for (const [name, comp] of Object.entries(icons)) {
      expect(comp, `${name} should be a component`).toBeTruthy();
    }
  });

  for (const [name, comp] of Object.entries(icons)) {
    describe(name, () => {
      it('renders an inline <svg> element', () => {
        const wrapper = mount(comp);
        expect(wrapper.find('svg').exists()).toBe(true);
      });

      it('is themeable via currentColor (no hardcoded colors)', () => {
        const html = mount(comp).html();
        // stroke or fill must resolve to currentColor so the icon follows text color.
        expect(html).toContain('currentColor');
        // No baked-in hex/rgb colors that would break theming.
        expect(html).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
        expect(html).not.toMatch(/rgb\(/);
      });

      it('never references a network resource (offline constraint)', () => {
        const html = mount(comp).html();
        expect(html).not.toMatch(/https?:/);
        expect(html).not.toMatch(/<image\b/);
        expect(html).not.toMatch(/xlink:href/);
        expect(html).not.toMatch(/url\(/);
      });

      it('is decorative by default (aria-hidden)', () => {
        const svg = mount(comp).find('svg');
        expect(svg.attributes('aria-hidden')).toBe('true');
      });

      it('respects the size prop for width and height', () => {
        const svg = mount(comp, { props: { size: 32 } }).find('svg');
        expect(svg.attributes('width')).toBe('32');
        expect(svg.attributes('height')).toBe('32');
      });

      it('defaults to a 20px square', () => {
        const svg = mount(comp).find('svg');
        expect(svg.attributes('width')).toBe('20');
        expect(svg.attributes('height')).toBe('20');
      });
    });
  }

  it('rotates the chevron based on the direction prop', () => {
    const down = mount(IconChevron).find('svg').attributes('style') ?? '';
    expect(down).toContain('rotate(0deg)');

    const up = mount(IconChevron, { props: { direction: 'up' } })
      .find('svg')
      .attributes('style');
    expect(up).toContain('rotate(180deg)');

    const left = mount(IconChevron, { props: { direction: 'left' } })
      .find('svg')
      .attributes('style');
    expect(left).toContain('rotate(90deg)');

    const right = mount(IconChevron, { props: { direction: 'right' } })
      .find('svg')
      .attributes('style');
    expect(right).toContain('rotate(-90deg)');
  });
});
