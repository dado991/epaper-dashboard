import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import FinanceForm from './FinanceForm.vue';

/**
 * Component tests for the Finance widget editor form.
 *
 * Validates: Requirements 4.1, 5.1
 *
 * The form exposes buildConfig() via defineExpose; @vue/test-utils surfaces
 * exposed members on wrapper.vm, so we invoke it directly and assert on the
 * emitted Widget_Config. We also exercise the repeatable holding-row editor
 * (add/remove) and confirm the optional quantity is parsed to a number and
 * omitted when blank/NaN.
 */

interface FinanceFormVm {
  buildConfig: () => Record<string, unknown>;
}

function mountForm(initialConfig: Record<string, unknown> = {}) {
  return mount(FinanceForm, {
    props: { initialConfig, widgetId: 1 },
  });
}

describe('FinanceForm', () => {
  describe('buildConfig() emitted keys (Req 4.1, 5.1)', () => {
    it('emits apiKey and holdings with symbol plus optional label/quantity', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-api-key"]').setValue('secret-key');
      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('AAPL');
      await wrapper.get('[data-testid="widget-cfg-finance-label-0"]').setValue('Apple');
      await wrapper.get('[data-testid="widget-cfg-finance-quantity-0"]').setValue('10');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();

      expect(cfg).toEqual({
        apiKey: 'secret-key',
        holdings: [{ symbol: 'AAPL', label: 'Apple', quantity: 10 }],
      });
    });

    it('omits blank optional label/quantity on the emitted holding', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-api-key"]').setValue('secret-key');
      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('MSFT');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();

      expect(cfg.holdings).toEqual([{ symbol: 'MSFT' }]);
    });

    it('drops rows whose symbol is empty', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-api-key"]').setValue('secret-key');

      // First row filled, second row left with a label but no symbol.
      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('GOOG');
      await wrapper.get('[data-testid="widget-cfg-finance-holding-add"]').trigger('click');
      await wrapper.get('[data-testid="widget-cfg-finance-label-1"]').setValue('Orphan');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();

      expect(cfg.holdings).toEqual([{ symbol: 'GOOG' }]);
    });

    it('trims whitespace on the symbol and drops a whitespace-only symbol row', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-api-key"]').setValue('secret-key');
      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('   ');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();

      expect(cfg.holdings).toEqual([]);
    });

    it('defaults to empty apiKey and no resolvable holdings for an empty config', () => {
      const wrapper = mountForm({});

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();

      expect(cfg).toEqual({ apiKey: '', holdings: [] });
    });
  });

  describe('holding rows add/remove', () => {
    it('adds a new holding row when the add button is clicked', async () => {
      const wrapper = mountForm({});

      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(1);

      await wrapper.get('[data-testid="widget-cfg-finance-holding-add"]').trigger('click');
      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(2);

      await wrapper.get('[data-testid="widget-cfg-finance-holding-add"]').trigger('click');
      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(3);
    });

    it('removes a holding row when its remove button is clicked', async () => {
      const wrapper = mountForm({
        holdings: [{ symbol: 'AAA' }, { symbol: 'BBB' }],
      });

      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(2);

      await wrapper.get('[data-testid="widget-cfg-finance-holding-remove-0"]').trigger('click');

      const rows = wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]');
      expect(rows).toHaveLength(1);

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();
      expect(cfg.holdings).toEqual([{ symbol: 'BBB' }]);
    });

    it('keeps at least one row after removing the last remaining row', async () => {
      const wrapper = mountForm({ holdings: [{ symbol: 'ONLY' }] });

      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(1);

      await wrapper.get('[data-testid="widget-cfg-finance-holding-remove-0"]').trigger('click');

      // A fresh empty row is re-added so the editor stays usable.
      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(1);
      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();
      expect(cfg.holdings).toEqual([]);
    });
  });

  describe('quantity is optional (Req 5.1)', () => {
    it('emits no quantity key for a holding with no quantity', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('TSLA');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();
      const holdings = cfg.holdings as Array<Record<string, unknown>>;

      expect(holdings).toHaveLength(1);
      expect(holdings[0]).not.toHaveProperty('quantity');
    });

    it('emits a numeric quantity when one is provided', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('TSLA');
      await wrapper.get('[data-testid="widget-cfg-finance-quantity-0"]').setValue('2.5');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();
      const holdings = cfg.holdings as Array<Record<string, unknown>>;

      expect(typeof holdings[0]?.quantity).toBe('number');
      expect(holdings[0]?.quantity).toBe(2.5);
    });

    it('omits the quantity when it is blank', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').setValue('NVDA');
      await wrapper.get('[data-testid="widget-cfg-finance-quantity-0"]').setValue('');

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();
      const holdings = cfg.holdings as Array<Record<string, unknown>>;

      expect(holdings[0]).not.toHaveProperty('quantity');
    });
  });

  describe('pre-population from initialConfig (Req 4.1)', () => {
    it('round-trips a full config through buildConfig()', () => {
      const initial = {
        apiKey: 'edit-key',
        holdings: [
          { symbol: 'AAPL', label: 'Apple', quantity: 10 },
          { symbol: 'BTC-USD' },
        ],
      };

      const wrapper = mountForm(initial);

      const cfg = (wrapper.vm as unknown as FinanceFormVm).buildConfig();

      expect(cfg).toEqual({
        apiKey: 'edit-key',
        holdings: [
          { symbol: 'AAPL', label: 'Apple', quantity: 10 },
          { symbol: 'BTC-USD' },
        ],
      });
    });

    it('renders one input row per pre-populated holding with the stored values', () => {
      const wrapper = mountForm({
        apiKey: 'k',
        holdings: [{ symbol: 'AAA' }, { symbol: 'BBB', quantity: 3 }, { symbol: 'CCC' }],
      });

      expect(wrapper.findAll('[data-testid="widget-cfg-finance-holding-row"]')).toHaveLength(3);
      expect(
        (wrapper.get('[data-testid="widget-cfg-finance-symbol-0"]').element as HTMLInputElement)
          .value,
      ).toBe('AAA');
      expect(
        (wrapper.get('[data-testid="widget-cfg-finance-symbol-2"]').element as HTMLInputElement)
          .value,
      ).toBe('CCC');
      expect(
        (wrapper.get('[data-testid="widget-cfg-finance-quantity-1"]').element as HTMLInputElement)
          .value,
      ).toBe('3');
    });
  });
});
