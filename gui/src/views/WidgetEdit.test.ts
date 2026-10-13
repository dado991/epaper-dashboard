import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h } from 'vue';
import WidgetEdit from './WidgetEdit.vue';
import { getWidget, generateWidgetPreview, type Widget, type WidgetDataSource } from '../api';

/**
 * Widget edit manual-fetch action visibility (Req 1.4, 2.5 — Phase 1 task 1.9).
 *
 * The "Fetch data now" action (and its surrounding Data section) is driven by
 * the backend's `dataSource` classification via `canFetchData` (remote only).
 * Static widgets (static_text / upload-mode static_image) and computed widgets
 * (datetime / countdown / world_clocks) carry nothing to fetch, so the action
 * is hidden for BOTH; it is shown only for remote widgets.
 *
 * `../api`, vue-router and the confirm dialog are mocked so the mount is
 * lightweight. `useEventLog` pulls `listEvents` from `../api`, kept inert.
 */

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { id: '5' } }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    getWidget: vi.fn(),
    generateWidgetPreview: vi.fn(),
    refreshWidgetData: vi.fn(),
    cloneWidget: vi.fn(),
    deleteWidget: vi.fn(),
    // useEventLog imports listEvents from this module; keep it inert.
    listEvents: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('../composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(false) }),
}));

// The real registry wires each widget type to a `defineAsyncComponent` that
// dynamically imports a .vue form. Those async imports can settle AFTER the
// test environment is torn down (EnvironmentTeardownError). Mock the registry
// so every type resolves to a trivial synchronous stub exposing buildConfig(),
// keeping the mount focused on the fetch-section visibility.
vi.mock('../components/widgets/index', () => {
  const StubForm = defineComponent({
    name: 'StubForm',
    setup(_, { expose }) {
      expose({ buildConfig: () => ({}) });
      return () => h('div', { 'data-testid': 'stub-type-form' });
    },
  });
  const types = [
    'static_text',
    'static_image',
    'datetime',
    'countdown',
    'google_calendar',
    'immich',
    'weather',
    'home_assistant',
    'world_clocks',
    'finance',
  ];
  const WIDGET_TYPE_REGISTRY = Object.fromEntries(
    types.map((t) => [t, { label: t, component: StubForm }]),
  );
  return { WIDGET_TYPE_REGISTRY, WIDGET_TYPES: types.map((value) => ({ value, label: value })) };
});

const getWidgetMock = vi.mocked(getWidget);
const generatePreviewMock = vi.mocked(generateWidgetPreview);

function makeWidget(type: string, dataSource: WidgetDataSource): Widget {
  return {
    id: 5,
    name: 'Edit Me',
    type,
    config: '{}',
    minFetchIntervalMinutes: 15,
    dataSource,
    dailyQuota: false,
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    previewGeneratedAt: null,
  };
}

async function mountEdit() {
  const wrapper = mount(WidgetEdit, {
    global: {
      // Stub the embedded EventLog so the mount focuses on the fetch-section
      // visibility rather than child internals. The type-specific forms are
      // mocked via the registry (see vi.mock above).
      stubs: { EventLog: true },
    },
  });
  await flushPromises();
  return wrapper;
}

describe('WidgetEdit manual-fetch action visibility (Req 1.4, 2.5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('hides the Fetch section for a static widget', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('static_text', 'static'));
    const wrapper = await mountEdit();

    expect(wrapper.find('[data-testid="widget-fetch-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="widget-fetch-btn"]').exists()).toBe(false);
  });

  it('hides the Fetch section for a computed widget', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('datetime', 'computed'));
    const wrapper = await mountEdit();

    expect(wrapper.find('[data-testid="widget-fetch-section"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="widget-fetch-btn"]').exists()).toBe(false);
  });

  it('shows the Fetch section and "Fetch data now" button for a remote widget', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('weather', 'remote'));
    const wrapper = await mountEdit();

    expect(wrapper.find('[data-testid="widget-fetch-section"]').exists()).toBe(true);
    const btn = wrapper.get('[data-testid="widget-fetch-btn"]');
    expect(btn.text()).toContain('Fetch data now');
  });

  it('hides the Fetch section for an upload-mode static_image (static) widget', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('static_image', 'static'));
    const wrapper = await mountEdit();

    expect(wrapper.find('[data-testid="widget-fetch-section"]').exists()).toBe(false);
  });
});

/**
 * Small/Large preview-size toggle (Req 9.4 — Phase 4 task 4.5).
 *
 * The widget edit page offers a Small/Large toggle for GENERATED previews. It
 * defaults to Small, and the chosen size is forwarded to
 * `generateWidgetPreview(id, config, previewSize)` when Generate Preview is
 * clicked. (The persisted preview stays Small; that is a backend concern.)
 */
describe('WidgetEdit preview-size toggle (Req 9.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the Small/Large toggle, defaulting to Small', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('static_text', 'static'));
    const wrapper = await mountEdit();

    const toggle = wrapper.get('[data-testid="widget-preview-size"]');
    const small = toggle.get('[data-value="small"]');
    const large = toggle.get('[data-value="large"]');
    expect(small.attributes('aria-checked')).toBe('true');
    expect(large.attributes('aria-checked')).toBe('false');
  });

  it('passes previewSize "small" to the API by default', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('static_text', 'static'));
    generatePreviewMock.mockResolvedValue(new Blob(['x'], { type: 'image/png' }));
    const wrapper = await mountEdit();

    await wrapper.get('[data-testid="widget-preview-btn"]').trigger('click');
    await flushPromises();

    expect(generatePreviewMock).toHaveBeenCalledTimes(1);
    expect(generatePreviewMock.mock.calls[0]![2]).toBe('small');
  });

  it('passes previewSize "large" after selecting Large', async () => {
    getWidgetMock.mockResolvedValue(makeWidget('static_text', 'static'));
    generatePreviewMock.mockResolvedValue(new Blob(['x'], { type: 'image/png' }));
    const wrapper = await mountEdit();

    await wrapper.get('[data-testid="widget-preview-size"] [data-value="large"]').trigger('click');
    await wrapper.get('[data-testid="widget-preview-btn"]').trigger('click');
    await flushPromises();

    expect(generatePreviewMock).toHaveBeenCalledTimes(1);
    expect(generatePreviewMock.mock.calls[0]![2]).toBe('large');
  });
});
