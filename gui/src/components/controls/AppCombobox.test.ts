import { describe, it, expect, beforeAll } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import AppCombobox from './AppCombobox.vue';

// jsdom does not implement CSS.escape, which the component uses when scrolling
// the active option into view. Polyfill it so keyboard navigation does not
// raise unhandled rejections during tests. This is a test-environment shim
// only; real browsers provide CSS.escape natively.
beforeAll(() => {
  const g = globalThis as unknown as { CSS?: { escape?: (v: string) => string } };
  if (!g.CSS) {
    g.CSS = {};
  }
  if (typeof g.CSS.escape !== 'function') {
    g.CSS.escape = (value: string) => String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  }
  // jsdom does not implement Element.scrollIntoView; stub it so the component's
  // "scroll active option into view" call is a no-op during tests.
  if (typeof Element.prototype.scrollIntoView !== 'function') {
    Element.prototype.scrollIntoView = () => {};
  }
});

interface Option<T extends string | number> {
  value: T;
  label: string;
}

const options: Option<string>[] = [
  { value: 'america_new_york', label: 'America/New_York' },
  { value: 'europe_london', label: 'Europe/London' },
  { value: 'europe_paris', label: 'Europe/Paris' },
  { value: 'asia_tokyo', label: 'Asia/Tokyo' },
];

function mountCombobox(props: Record<string, unknown> = {}): VueWrapper {
  return mount(AppCombobox, {
    props: { modelValue: null, options, ...props },
  }) as VueWrapper;
}

/**
 * Reference filter used by Property 3: case-insensitive substring match,
 * preserving the input order of the option list.
 */
function referenceFilter<T extends string | number>(opts: Option<T>[], query: string): Option<T>[] {
  const q = query.trim().toLowerCase();
  if (q === '') {
    return opts;
  }
  return opts.filter((o) => o.label.toLowerCase().includes(q));
}

describe('AppCombobox', () => {
  it('renders a role="combobox" input with the correct ARIA attributes', () => {
    const wrapper = mountCombobox();
    const input = wrapper.find('input[role="combobox"]');
    expect(input.exists()).toBe(true);
    expect(input.attributes('aria-haspopup')).toBe('listbox');
    expect(input.attributes('aria-expanded')).toBe('false');
    const controls = input.attributes('aria-controls');
    expect(controls).toBeTruthy();
    // aria-controls references the listbox element id.
    expect(wrapper.find(`#${controls}`).attributes('role')).toBe('listbox');
  });

  it('displays the selected option label when a modelValue is bound', () => {
    const wrapper = mountCombobox({ modelValue: 'europe_paris' });
    expect((wrapper.find('input').element as HTMLInputElement).value).toBe('Europe/Paris');
  });

  it('opens the listbox on focus and sets aria-expanded=true', async () => {
    const wrapper = mountCombobox();
    await wrapper.find('input').trigger('focus');
    expect(wrapper.find('input').attributes('aria-expanded')).toBe('true');
    expect(wrapper.find('ul[role="listbox"]').isVisible()).toBe(true);
    expect(wrapper.findAll('li[role="option"]')).toHaveLength(options.length);
  });

  it('filters options case-insensitively on input, preserving order', async () => {
    const wrapper = mountCombobox();
    const input = wrapper.find('input');
    await input.trigger('focus');
    await input.setValue('euro');
    const labels = wrapper.findAll('li[role="option"]').map((li) => li.text());
    expect(labels).toEqual(['Europe/London', 'Europe/Paris']);
  });

  it('marks the selected option with aria-selected=true', async () => {
    const wrapper = mountCombobox({ modelValue: 'asia_tokyo' });
    await wrapper.find('input').trigger('focus');
    const selected = wrapper
      .findAll('li[role="option"]')
      .filter((li) => li.attributes('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
    expect(selected[0]!.text()).toContain('Asia/Tokyo');
  });

  it('ArrowDown moves the active option and updates aria-activedescendant', async () => {
    const wrapper = mountCombobox();
    const input = wrapper.find('input');
    await input.trigger('focus');
    await input.trigger('keydown', { key: 'ArrowDown' });
    const active = input.attributes('aria-activedescendant');
    expect(active).toBeTruthy();
    const activeLi = wrapper.find(`#${active}`);
    expect(activeLi.classes()).toContain('is-active');
  });

  it('ArrowUp from the top wraps to the last option', async () => {
    const wrapper = mountCombobox();
    const input = wrapper.find('input');
    await input.trigger('focus'); // active on index 0
    await input.trigger('keydown', { key: 'ArrowUp' });
    const active = input.attributes('aria-activedescendant');
    const activeLi = wrapper.find(`#${active}`);
    expect(activeLi.text()).toContain('Asia/Tokyo');
  });

  it('Enter selects the active option and emits its value', async () => {
    const wrapper = mountCombobox();
    const input = wrapper.find('input');
    await input.trigger('focus');
    await input.trigger('keydown', { key: 'ArrowDown' }); // move to index 1
    await input.trigger('keydown', { key: 'Enter' });
    const emitted = wrapper.emitted('update:modelValue');
    expect(emitted).toBeTruthy();
    expect(emitted?.[0]).toEqual(['europe_london']);
    // Selection closes the listbox.
    expect(wrapper.find('input').attributes('aria-expanded')).toBe('false');
  });

  it('Escape closes the listbox without emitting', async () => {
    const wrapper = mountCombobox();
    const input = wrapper.find('input');
    await input.trigger('focus');
    expect(input.attributes('aria-expanded')).toBe('true');
    await input.trigger('keydown', { key: 'Escape' });
    expect(wrapper.find('input').attributes('aria-expanded')).toBe('false');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
  });

  it('selecting an option via mousedown emits its value', async () => {
    const wrapper = mountCombobox();
    await wrapper.find('input').trigger('focus');
    const items = wrapper.findAll('li[role="option"]');
    await items[2]!.trigger('mousedown');
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['europe_paris']);
  });

  it('does not open or react to keys when disabled', async () => {
    const wrapper = mountCombobox({ disabled: true });
    const input = wrapper.find('input');
    expect((input.element as HTMLInputElement).disabled).toBe(true);
    await input.trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.find('input').attributes('aria-expanded')).toBe('false');
  });

  it('passes dataTestid and placeholder through to the input', () => {
    const wrapper = mountCombobox({ dataTestid: 'tz-combobox', placeholder: 'Search timezone' });
    const input = wrapper.find('input');
    expect(input.attributes('data-testid')).toBe('tz-combobox');
    expect(input.attributes('placeholder')).toBe('Search timezone');
  });

  describe('empty state', () => {
    it('shows a non-interactive "No matches" row when nothing matches', async () => {
      const wrapper = mountCombobox();
      const input = wrapper.find('input');
      await input.trigger('focus');
      await input.setValue('zzz-no-such-zone');
      expect(wrapper.findAll('li[role="option"]')).toHaveLength(1);
      const empty = wrapper.find('.app-combobox__empty');
      expect(empty.exists()).toBe(true);
      expect(empty.text()).toBe('No matches');
      expect(empty.attributes('aria-disabled')).toBe('true');
      expect(empty.attributes('aria-selected')).toBe('false');
      // No active descendant while there are no matches.
      expect(wrapper.find('input').attributes('aria-activedescendant')).toBeUndefined();
    });

    it('blocks selection while no options match', async () => {
      const wrapper = mountCombobox();
      const input = wrapper.find('input');
      await input.trigger('focus');
      await input.setValue('zzz-no-such-zone');

      // Enter must not select anything (activeIndex is -1 with no matches).
      await input.trigger('keydown', { key: 'Enter' });
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();

      // Clicking the empty row must not select anything either.
      await wrapper.find('.app-combobox__empty').trigger('mousedown');
      expect(wrapper.emitted('update:modelValue')).toBeUndefined();
    });
  });

  // Property 3: Combobox filtering is exact.
  // Validates: Requirements 6.2
  it('Property 3: filtered result is exactly the case-insensitive substring matches in input order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            value: fc.string({ minLength: 1, maxLength: 6 }),
            label: fc.string({ maxLength: 12 }),
          }),
          { maxLength: 15 },
        ),
        fc.string({ maxLength: 6 }),
        async (rawOpts, query) => {
          // Ensure unique values so :key and value lookups are well-defined.
          const seen = new Set<string>();
          const opts = rawOpts
            .filter((o) => {
              if (seen.has(o.value)) {
                return false;
              }
              seen.add(o.value);
              return true;
            })
            .map((o) => ({ value: o.value, label: o.label }));

          const wrapper = mount(AppCombobox, {
            props: { modelValue: null, options: opts },
          });
          const input = wrapper.find('input');
          // Open then type the query, awaiting the reactive DOM update.
          await input.trigger('focus');
          await input.setValue(query);
          await flushPromises();

          // Real option rows only (the "No matches" row carries a distinct class
          // and has no option-label span). Compare via trimmed textContent on both
          // sides: @vue/test-utils normalizes whitespace, so we normalize the
          // expected labels identically. Membership and order are still asserted.
          const rendered = wrapper
            .findAll('li[role="option"]')
            .filter((li) => !li.classes().includes('app-combobox__empty'))
            .map((li) => li.find('.app-combobox__option-label').text());

          const expected = referenceFilter(opts, query).map((o) => o.label.trim());
          expect(rendered).toEqual(expected);
          wrapper.unmount();
        },
      ),
      { numRuns: 120 },
    );
    // Mounts the component once per run (120); allow headroom over the 5s
    // default when the suite runs with parallel workers.
  }, 30000);

  // Property 4: Control value contract round-trips.
  // Validates: Requirements 6.5, 7.3
  it('Property 4: selecting any option emits its typed value and binding reflects it as selected', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .uniqueArray(fc.string({ minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 10 })
          .chain((values) =>
            fc.record({
              options: fc.constant(values.map((v, i) => ({ value: v, label: `Zone ${i} ${v}` }))),
              chosenIndex: fc.integer({ min: 0, max: values.length - 1 }),
            }),
          ),
        async ({ options: opts, chosenIndex }) => {
          const chosen = opts[chosenIndex]!;

          // Emit contract: selecting the option (by mousedown) emits its typed value.
          const wrapper = mount(AppCombobox, {
            props: { modelValue: null, options: opts },
          });
          const input = wrapper.find('input');
          await input.trigger('focus');
          await flushPromises();
          const items = wrapper
            .findAll('li[role="option"]')
            .filter((li) => !li.classes().includes('app-combobox__empty'));
          await items[chosenIndex]!.trigger('mousedown');
          await flushPromises();
          const emitted = wrapper.emitted('update:modelValue');
          expect(emitted?.[emitted.length - 1]).toEqual([chosen.value]);
          wrapper.unmount();

          // Reflection contract: binding modelValue displays the matching label.
          const bound = mount(AppCombobox, {
            props: { modelValue: chosen.value, options: opts },
          });
          expect((bound.find('input').element as HTMLInputElement).value).toBe(chosen.label);
          bound.unmount();
        },
      ),
      { numRuns: 100 },
    );
    // Two mounts per run (200 total); same headroom as Property 3.
  }, 30000);
});
