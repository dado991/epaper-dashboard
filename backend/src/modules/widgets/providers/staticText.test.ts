import { describe, expect, it } from 'vitest';
import { staticTextProvider } from './staticText.js';

describe('staticTextProvider.render', () => {
  it('wraps long unbroken strings instead of clipping them', () => {
    const html = staticTextProvider.render({ text: 'A'.repeat(200) }, { text: 'A'.repeat(200) });
    expect(html).toContain('overflow-wrap: anywhere');
  });

  it('escapes HTML in the text', () => {
    const html = staticTextProvider.render({ text: '<b>x</b>' }, { text: '<b>x</b>' });
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
