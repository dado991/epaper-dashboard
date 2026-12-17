import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import WorldClocksForm from './WorldClocksForm.vue';

/**
 * Component tests for the World Clocks widget editor form.
 *
 * Validates: Requirements 3.1, 3.2, 3.3, 3.4
 *
 * The form exposes buildConfig() via defineExpose; @vue/test-utils surfaces
 * exposed members on wrapper.vm, so we invoke it directly and assert on the
 * emitted WorldClocksConfig. We also exercise the repeatable clock-row editor
 * (add/remove), the single-home radio behavior, incomplete-row validation, and
 * round-tripping a pre-populated config.
 */

interface WorldClocksFormVm {
  buildConfig: () => Record<string, unknown>;
}

function mountForm(initialConfig: Record<string, unknown> = {}) {
  return mount(WorldClocksForm, {
    props: { initialConfig, widgetId: 1 },
  });
}

// Control-aware value setter. displayStyle migrated to AppSegmented
// (role="radiogroup") and the show-* toggles to AppSwitch (role="switch") while
// keeping their data-testids, so this helper interacts with whichever control
// carries the testid, mirroring the ImmichForm test's helper:
//   - AppSegmented (role="radiogroup"): click the option whose data-value matches
//   - AppSwitch (role="switch"): toggle so aria-checked matches the boolean
//   - native input: setValue as before
async function setValue(wrapper: VueWrapper, testId: string, value: string | boolean) {
  const el = wrapper.get(`[data-testid="${testId}"]`);
  const role = el.attributes('role');

  if (role === 'radiogroup') {
    const option = el.findAll('[role="radio"]').find((o) => o.attributes('data-value') === value);
    if (!option) {
      throw new Error(`No segmented option with value "${String(value)}" in ${testId}`);
    }
    await option.trigger('click');
    return;
  }

  if (role === 'switch') {
    const isChecked = el.attributes('aria-checked') === 'true';
    if (isChecked !== value) {
      await el.trigger('click');
    }
    return;
  }

  await el.setValue(value);
}

describe('WorldClocksForm', () => {
  describe('buildConfig() emitted keys (Req 3.1, 3.3, 3.4)', () => {
    it('emits clocks, displayStyle and the show-* toggles', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Europe/Rome');

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();

      expect(cfg).toEqual({
        clocks: [{ label: 'Rome', timezone: 'Europe/Rome', isHome: true }],
        displayStyle: 'analog',
        showOffset: true,
        showDate: false,
        showSeconds: false,
      });
    });

    it('reflects the chosen display style and toggled show-* options', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Tokyo');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Asia/Tokyo');

      await setValue(wrapper, 'widget-cfg-wc-display-style', 'digital');
      await setValue(wrapper, 'widget-cfg-wc-show-offset', false);
      await setValue(wrapper, 'widget-cfg-wc-show-date', true);
      await setValue(wrapper, 'widget-cfg-wc-show-seconds', true);

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();

      expect(cfg.displayStyle).toBe('digital');
      expect(cfg.showOffset).toBe(false);
      expect(cfg.showDate).toBe(true);
      expect(cfg.showSeconds).toBe(true);
    });

    it('drops fully-empty rows and flags the first kept clock as home', async () => {
      const wrapper = mountForm({});

      // Fill the first row, add a second row, and leave it entirely empty.
      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Europe/Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-add"]').trigger('click');

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();

      expect(cfg.clocks).toEqual([{ label: 'Rome', timezone: 'Europe/Rome', isHome: true }]);
    });

    it('emits isHome only on the home clock, not on the others', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Europe/Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-add"]').trigger('click');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-1"]').setValue('Tokyo');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-1"]').setValue('Asia/Tokyo');

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();

      expect(cfg.clocks).toEqual([
        { label: 'Rome', timezone: 'Europe/Rome', isHome: true },
        { label: 'Tokyo', timezone: 'Asia/Tokyo' },
      ]);
    });
  });

  describe('clock rows add/remove (Req 3.1)', () => {
    it('starts with a single row and adds rows on Add clock', async () => {
      const wrapper = mountForm({});

      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(1);

      await wrapper.get('[data-testid="widget-cfg-wc-clock-add"]').trigger('click');
      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(2);

      await wrapper.get('[data-testid="widget-cfg-wc-clock-add"]').trigger('click');
      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(3);
    });

    it('removes a row when its remove button is clicked', async () => {
      const wrapper = mountForm({
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo' },
        ],
      });

      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(2);

      await wrapper.get('[data-testid="widget-cfg-wc-clock-remove-0"]').trigger('click');

      const rows = wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]');
      expect(rows).toHaveLength(1);

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();
      expect(cfg.clocks).toEqual([{ label: 'Tokyo', timezone: 'Asia/Tokyo', isHome: true }]);
    });

    it('keeps at least one row after removing the last remaining row', async () => {
      const wrapper = mountForm({ clocks: [{ label: 'Rome', timezone: 'Europe/Rome' }] });

      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(1);

      await wrapper.get('[data-testid="widget-cfg-wc-clock-remove-0"]').trigger('click');

      // A fresh empty row is re-added so the editor stays usable.
      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(1);
      // The remaining row is empty, so saving is refused.
      expect(() => (wrapper.vm as unknown as WorldClocksFormVm).buildConfig()).toThrow(
        /at least one clock/i,
      );
    });
  });

  describe('home radio moves the isHome flag (Req 3.4)', () => {
    it('defaults the first row to home', () => {
      const wrapper = mountForm({
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo' },
        ],
      });

      const home0 = wrapper.get('[data-testid="widget-cfg-wc-clock-home-0"]')
        .element as HTMLInputElement;
      const home1 = wrapper.get('[data-testid="widget-cfg-wc-clock-home-1"]')
        .element as HTMLInputElement;

      expect(home0.checked).toBe(true);
      expect(home1.checked).toBe(false);
    });

    it('moves the home flag to the selected row, leaving only one home', async () => {
      const wrapper = mountForm({
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo' },
          { label: 'New York', timezone: 'America/New_York' },
        ],
      });

      // Select the second row as home.
      await wrapper.get('[data-testid="widget-cfg-wc-clock-home-1"]').trigger('change');

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();
      const clocks = cfg.clocks as Array<Record<string, unknown>>;

      // Exactly one clock carries isHome, and it is Tokyo (index 1).
      const homeCount = clocks.filter((c) => c.isHome === true).length;
      expect(homeCount).toBe(1);
      expect(clocks[1]).toEqual({ label: 'Tokyo', timezone: 'Asia/Tokyo', isHome: true });
      expect(clocks[0]).not.toHaveProperty('isHome');
      expect(clocks[2]).not.toHaveProperty('isHome');
    });

    it('honors an isHome flag set on a non-first clock in initialConfig', () => {
      const wrapper = mountForm({
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo', isHome: true },
        ],
      });

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();
      const clocks = cfg.clocks as Array<Record<string, unknown>>;

      expect(clocks[0]).not.toHaveProperty('isHome');
      expect(clocks[1]).toEqual({ label: 'Tokyo', timezone: 'Asia/Tokyo', isHome: true });
    });
  });

  describe('incomplete-row validation blocks save (Req 3.2)', () => {
    it('throws from buildConfig when a row has a label but no time zone', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Rome');
      // timezone left blank -> incomplete row

      expect(() => (wrapper.vm as unknown as WorldClocksFormVm).buildConfig()).toThrow(
        /label and a time zone/i,
      );

      const error = wrapper.get('[data-testid="widget-cfg-wc-validation-error"]');
      expect(error.text()).toMatch(/label and a time zone/i);
    });

    it('throws from buildConfig when a row has a time zone but no label', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Europe/Rome');
      // label left blank -> incomplete row

      expect(() => (wrapper.vm as unknown as WorldClocksFormVm).buildConfig()).toThrow(
        /label and a time zone/i,
      );
    });

    it('does not throw when every partial row is fully completed', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Europe/Rome');

      expect(() => (wrapper.vm as unknown as WorldClocksFormVm).buildConfig()).not.toThrow();
      expect(wrapper.find('[data-testid="widget-cfg-wc-validation-error"]').exists()).toBe(false);
    });

    it('does not complain about a missing clock before the first save attempt', () => {
      const wrapper = mountForm({});
      expect(wrapper.find('[data-testid="widget-cfg-wc-validation-error"]').exists()).toBe(false);
    });
    it('blocks save when no clock is filled in', async () => {
      const wrapper = mountForm({});
      expect(() => (wrapper.vm as unknown as WorldClocksFormVm).buildConfig()).toThrow(
        /at least one clock/i,
      );
      await wrapper.vm.$nextTick();
      expect(wrapper.get('[data-testid="widget-cfg-wc-validation-error"]').text()).toMatch(
        /at least one clock/i,
      );
    });
    it('blocks save for an unknown time zone', async () => {
      const wrapper = mountForm({});
      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Mars');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Mars/Olympus');
      expect(() => (wrapper.vm as unknown as WorldClocksFormVm).buildConfig()).toThrow(
        /Mars\/Olympus.*not a valid IANA time zone/,
      );
      await wrapper.vm.$nextTick();
      expect(wrapper.get('[data-testid="widget-cfg-wc-validation-error"]').text()).toMatch(
        /Mars\/Olympus/,
      );
    });
    it('drops a fully-empty extra row on save', async () => {
      const wrapper = mountForm({});
      await wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').setValue('Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-tz-0"]').setValue('Europe/Rome');
      await wrapper.get('[data-testid="widget-cfg-wc-clock-add"]').trigger('click');
      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();
      expect(cfg.clocks).toEqual([{ label: 'Rome', timezone: 'Europe/Rome', isHome: true }]);
    });
  });

  describe('pre-population from initialConfig (Req 3.1, 3.3)', () => {
    it('round-trips a full config through buildConfig()', () => {
      const initial = {
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo', isHome: true },
          { label: 'New York', timezone: 'America/New_York' },
        ],
        displayStyle: 'digital',
        showOffset: false,
        showDate: true,
        showSeconds: true,
      };

      const wrapper = mountForm(initial);

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();

      expect(cfg).toEqual({
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo', isHome: true },
          { label: 'New York', timezone: 'America/New_York' },
        ],
        displayStyle: 'digital',
        showOffset: false,
        showDate: true,
        showSeconds: true,
      });
    });

    it('renders one row per pre-populated clock with the stored values', () => {
      const wrapper = mountForm({
        clocks: [
          { label: 'Rome', timezone: 'Europe/Rome' },
          { label: 'Tokyo', timezone: 'Asia/Tokyo' },
        ],
      });

      expect(wrapper.findAll('[data-testid="widget-cfg-wc-clock-row"]')).toHaveLength(2);
      expect(
        (wrapper.get('[data-testid="widget-cfg-wc-clock-label-0"]').element as HTMLInputElement)
          .value,
      ).toBe('Rome');
      expect(
        (wrapper.get('[data-testid="widget-cfg-wc-clock-tz-1"]').element as HTMLInputElement).value,
      ).toBe('Asia/Tokyo');
    });

    it('defaults display style to analog and toggles to on/off/off when config is empty', () => {
      const wrapper = mountForm({ clocks: [{ label: 'Rome', timezone: 'Europe/Rome' }] });

      const cfg = (wrapper.vm as unknown as WorldClocksFormVm).buildConfig();

      expect(cfg.displayStyle).toBe('analog');
      expect(cfg.showOffset).toBe(true);
      expect(cfg.showDate).toBe(false);
      expect(cfg.showSeconds).toBe(false);
    });
  });
});
