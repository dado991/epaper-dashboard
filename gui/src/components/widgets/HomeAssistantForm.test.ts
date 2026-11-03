import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import HomeAssistantForm from './HomeAssistantForm.vue';

/**
 * Component tests for the Home Assistant widget editor form.
 *
 * Validates: Requirements 1.1, 2.1
 *
 * The form exposes buildConfig() via defineExpose; @vue/test-utils surfaces
 * exposed members on wrapper.vm, so we invoke it directly and assert on the
 * emitted Widget_Config. We also exercise the repeatable entity-row editor
 * (add/remove) and confirm the Test_Connection button issues the api call.
 */

// Mock the api module so the Test_Connection button does not hit the network.
// checkHomeAssistantConnection resolves { ok, error } like the real helper.
const checkHomeAssistantConnection = vi.fn(async () => ({ ok: true }));
vi.mock('../../api', () => ({
  checkHomeAssistantConnection: (...args: unknown[]) => checkHomeAssistantConnection(...args),
}));

interface HomeAssistantFormVm {
  buildConfig: () => Record<string, unknown>;
}

function mountForm(initialConfig: Record<string, unknown> = {}) {
  return mount(HomeAssistantForm, {
    props: { initialConfig, widgetId: 1 },
  });
}

beforeEach(() => {
  checkHomeAssistantConnection.mockClear();
  checkHomeAssistantConnection.mockResolvedValue({ ok: true });
});

describe('HomeAssistantForm', () => {
  describe('buildConfig() emitted keys (Req 1.1, 2.1)', () => {
    it('emits baseUrl, token and entities with entityId plus optional label/icon', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-ha-base-url"]').setValue('http://ha.local:8123');
      await wrapper.get('[data-testid="widget-cfg-ha-token"]').setValue('secret-token');
      await wrapper.get('[data-testid="widget-cfg-ha-entity-id-0"]').setValue('sensor.temperature');
      await wrapper.get('[data-testid="widget-cfg-ha-entity-label-0"]').setValue('Temperature');
      await wrapper.get('[data-testid="widget-cfg-ha-entity-icon-0"]').setValue('thermometer');

      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();

      expect(cfg).toEqual({
        baseUrl: 'http://ha.local:8123',
        token: 'secret-token',
        entities: [{ entityId: 'sensor.temperature', label: 'Temperature', icon: 'thermometer' }],
      });
    });

    it('omits blank optional label/icon on the emitted entity', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-ha-base-url"]').setValue('http://ha.local:8123');
      await wrapper.get('[data-testid="widget-cfg-ha-token"]').setValue('secret-token');
      await wrapper.get('[data-testid="widget-cfg-ha-entity-id-0"]').setValue('light.kitchen');

      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();

      expect(cfg.entities).toEqual([{ entityId: 'light.kitchen' }]);
    });

    it('drops rows whose entityId is empty', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-ha-base-url"]').setValue('http://ha.local:8123');
      await wrapper.get('[data-testid="widget-cfg-ha-token"]').setValue('secret-token');

      // First row filled, second row left with a label but no entity id.
      await wrapper.get('[data-testid="widget-cfg-ha-entity-id-0"]').setValue('sensor.humidity');
      await wrapper.get('[data-testid="widget-cfg-ha-entity-add"]').trigger('click');
      await wrapper.get('[data-testid="widget-cfg-ha-entity-label-1"]').setValue('Orphan');

      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();

      expect(cfg.entities).toEqual([{ entityId: 'sensor.humidity' }]);
    });

    it('defaults to empty baseUrl/token and no resolvable entities for an empty config', () => {
      const wrapper = mountForm({});

      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();

      expect(cfg).toEqual({ baseUrl: '', token: '', entities: [] });
    });
  });

  describe('entity rows add/remove', () => {
    it('adds a new entity row when the add button is clicked', async () => {
      const wrapper = mountForm({});

      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(1);

      await wrapper.get('[data-testid="widget-cfg-ha-entity-add"]').trigger('click');
      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(2);

      await wrapper.get('[data-testid="widget-cfg-ha-entity-add"]').trigger('click');
      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(3);
    });

    it('removes an entity row when its remove button is clicked', async () => {
      const wrapper = mountForm({
        entities: [{ entityId: 'sensor.a' }, { entityId: 'sensor.b' }],
      });

      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(2);

      await wrapper.get('[data-testid="widget-cfg-ha-entity-remove-0"]').trigger('click');

      const rows = wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]');
      expect(rows).toHaveLength(1);

      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();
      expect(cfg.entities).toEqual([{ entityId: 'sensor.b' }]);
    });

    it('keeps at least one row after removing the last remaining row', async () => {
      const wrapper = mountForm({ entities: [{ entityId: 'sensor.only' }] });

      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(1);

      await wrapper.get('[data-testid="widget-cfg-ha-entity-remove-0"]').trigger('click');

      // A fresh empty row is re-added so the editor stays usable.
      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(1);
      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();
      expect(cfg.entities).toEqual([]);
    });
  });

  describe('test connection (Req 1.6)', () => {
    it('calls checkHomeAssistantConnection with the base URL and token when clicked', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-ha-base-url"]').setValue('http://ha.local:8123');
      await wrapper.get('[data-testid="widget-cfg-ha-token"]').setValue('secret-token');

      await wrapper.get('[data-testid="widget-ha-test-connection-btn"]').trigger('click');
      await wrapper.vm.$nextTick();

      expect(checkHomeAssistantConnection).toHaveBeenCalledTimes(1);
      expect(checkHomeAssistantConnection).toHaveBeenCalledWith(
        'http://ha.local:8123',
        'secret-token',
      );
    });

    it('does not issue the call when base URL or token is missing', async () => {
      const wrapper = mountForm({});

      // Button is disabled without both fields; clicking should not call the api.
      await wrapper.get('[data-testid="widget-ha-test-connection-btn"]').trigger('click');
      await wrapper.vm.$nextTick();

      expect(checkHomeAssistantConnection).not.toHaveBeenCalled();
    });

    it('surfaces the success result after a successful check', async () => {
      const wrapper = mountForm({});

      await wrapper.get('[data-testid="widget-cfg-ha-base-url"]').setValue('http://ha.local:8123');
      await wrapper.get('[data-testid="widget-cfg-ha-token"]').setValue('secret-token');

      await wrapper.get('[data-testid="widget-ha-test-connection-btn"]').trigger('click');
      await new Promise((resolve) => setTimeout(resolve, 0));
      await wrapper.vm.$nextTick();

      expect(wrapper.find('[data-testid="widget-ha-connection-success"]').exists()).toBe(true);
    });
  });

  describe('pre-population from initialConfig (Req 1.4)', () => {
    it('round-trips a full config through buildConfig()', () => {
      const initial = {
        baseUrl: 'http://192.168.1.10:8123',
        token: 'edit-token',
        entities: [
          { entityId: 'sensor.temperature', label: 'Temp', icon: 'thermometer' },
          { entityId: 'light.kitchen' },
        ],
      };

      const wrapper = mountForm(initial);

      const cfg = (wrapper.vm as unknown as HomeAssistantFormVm).buildConfig();

      expect(cfg).toEqual({
        baseUrl: 'http://192.168.1.10:8123',
        token: 'edit-token',
        entities: [
          { entityId: 'sensor.temperature', label: 'Temp', icon: 'thermometer' },
          { entityId: 'light.kitchen' },
        ],
      });
    });

    it('renders one input row per pre-populated entity', () => {
      const wrapper = mountForm({
        baseUrl: 'http://ha.local',
        token: 't',
        entities: [{ entityId: 'sensor.a' }, { entityId: 'sensor.b' }, { entityId: 'sensor.c' }],
      });

      expect(wrapper.findAll('[data-testid="widget-cfg-ha-entity-row"]')).toHaveLength(3);
      expect(
        (wrapper.get('[data-testid="widget-cfg-ha-entity-id-0"]').element as HTMLInputElement)
          .value,
      ).toBe('sensor.a');
      expect(
        (wrapper.get('[data-testid="widget-cfg-ha-entity-id-2"]').element as HTMLInputElement)
          .value,
      ).toBe('sensor.c');
    });
  });
});
