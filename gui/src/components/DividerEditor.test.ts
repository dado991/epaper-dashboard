import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import DividerEditor from './DividerEditor.vue';
import { listDevices, type Device, type DividerPercentages, type LayoutTemplate } from '../api';

/**
 * Component tests for the Divider_Editor.
 *
 * Covers: a draggable divider + numeric input per track for multi-track Regions
 * (5.1); no dividers/inputs for `single` (5.2); the spanning-slot presets edit
 * only the split column's row Region (5.8); invalid numeric entries are flagged
 * and the last valid value is retained (5.10); the Preview_Panel default
 * dimensions and the Device_Preview_Selector options/behavior (6.1–6.4, 6.7).
 *
 * `listDevices` is mocked so the selector can be driven without a backend. The
 * base-preset geometry (`template`) is sourced from the real
 * `layoutTemplates.ts` registry so slot placement matches production.
 *
 * Validates: Requirements 5.1, 5.2, 5.8, 5.10, 6.1, 6.2, 6.3, 6.4, 6.7
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    listDevices: vi.fn(),
  };
});

const listDevicesMock = vi.mocked(listDevices);

/**
 * The seven base-preset geometries, mirrored from the backend
 * `layoutTemplates.ts` registry (kept inline so the gui test stays within its
 * own workspace). The editor consumes this `template` structure as a prop.
 */
const TEMPLATES: Record<string, LayoutTemplate> = {
  single: {
    label: 'Single',
    slotCount: 1,
    columns: 1,
    rows: 1,
    slots: [{ colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 }],
  },
  '2x1': {
    label: '2 Columns',
    slotCount: 2,
    columns: 2,
    rows: 1,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
    ],
  },
  '1x3': {
    label: '3 Rows',
    slotCount: 3,
    columns: 1,
    rows: 3,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
      { colStart: 1, colEnd: 2, rowStart: 3, rowEnd: 4 },
    ],
  },
  '2x2': {
    label: '2x2 Grid',
    slotCount: 4,
    columns: 2,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
      { colStart: 2, colEnd: 3, rowStart: 2, rowEnd: 3 },
    ],
  },
  '1large2small': {
    label: '1 Large + 2 Small (right)',
    slotCount: 3,
    columns: 2,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 3 },
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 2 },
      { colStart: 2, colEnd: 3, rowStart: 2, rowEnd: 3 },
    ],
  },
  '2small1large': {
    label: '2 Small + 1 Large (left)',
    slotCount: 3,
    columns: 2,
    rows: 2,
    slots: [
      { colStart: 1, colEnd: 2, rowStart: 1, rowEnd: 2 },
      { colStart: 1, colEnd: 2, rowStart: 2, rowEnd: 3 },
      { colStart: 2, colEnd: 3, rowStart: 1, rowEnd: 3 },
    ],
  },
};

function templateFor(key: string): LayoutTemplate {
  const t = TEMPLATES[key];
  if (!t) {
    throw new Error(`unknown template ${key}`);
  }
  return { ...t, slots: t.slots.map((s) => ({ ...s })) };
}

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: 1,
    name: 'Kitchen',
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    conversionThreshold: 128,
    imageFormat: 'png',
    screenType: 'epaper',
    renderMode: 'lazy',
    minRenderIntervalSeconds: 300,
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

/**
 * Mounts DividerEditor inside a host that owns the v-model so divider/input
 * edits are observable via the host's live percentages.
 */
function mountEditor(opts: {
  basePresetKey: string;
  initial: DividerPercentages;
  devices?: Device[];
}) {
  const Host = defineComponent({
    setup() {
      const dp = ref<DividerPercentages>({
        columnSizes: [...opts.initial.columnSizes],
        rowSizes: [...opts.initial.rowSizes],
      });
      return { dp };
    },
    render() {
      return h(DividerEditor, {
        modelValue: this.dp,
        basePresetKey: opts.basePresetKey,
        template: templateFor(opts.basePresetKey),
        devices: opts.devices,
        'onUpdate:modelValue': (v: DividerPercentages) => {
          this.dp = v;
        },
      });
    },
  });
  const wrapper = mount(Host);
  const host = wrapper.vm as unknown as { dp: DividerPercentages };
  return { wrapper, host };
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

function find(wrapper: VueWrapper, testId: string) {
  return wrapper.find(`[data-testid="${testId}"]`);
}

/**
 * Dispatches a native pointer-like event on `el`. jsdom has no PointerEvent and
 * VTU won't let us set an event's target, so we build a MouseEvent, decorate it
 * with the pointer fields the handler reads, and stub the pointer-capture
 * methods the handler calls. Dispatching natively gives the handler the real
 * `event.target` (the handle element).
 */
function dispatchPointer(
  el: HTMLElement,
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  init: { pointerId: number; clientX: number; clientY: number },
): void {
  el.setPointerCapture = () => {};
  el.releasePointerCapture = () => {};
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId });
  el.dispatchEvent(event);
}

beforeEach(() => {
  listDevicesMock.mockReset();
  listDevicesMock.mockResolvedValue([]);
});

describe('DividerEditor — dividers & inputs per Region (Req 5.1, 5.2)', () => {
  it('renders a divider and a numeric input per track for a 2-track column axis (5.1)', () => {
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    // Two column tracks → two inputs and one divider between them.
    expect(find(wrapper, 'column-input-0').exists()).toBe(true);
    expect(find(wrapper, 'column-input-1').exists()).toBe(true);
    expect(find(wrapper, 'column-divider-0').exists()).toBe(true);
    // No row dividers for a single-row preset.
    expect(find(wrapper, 'axis-row').exists()).toBe(false);
  });

  it('renders a divider + input per track for every track of a 3-row axis (5.1)', () => {
    const { wrapper } = mountEditor({
      basePresetKey: '1x3',
      initial: { columnSizes: [100], rowSizes: [33.33, 33.33, 33.33] },
      devices: [],
    });
    // Three row tracks → three inputs and two dividers.
    expect(find(wrapper, 'row-input-0').exists()).toBe(true);
    expect(find(wrapper, 'row-input-1').exists()).toBe(true);
    expect(find(wrapper, 'row-input-2').exists()).toBe(true);
    expect(find(wrapper, 'row-divider-0').exists()).toBe(true);
    expect(find(wrapper, 'row-divider-1').exists()).toBe(true);
    // No column dividers for a single-column preset.
    expect(find(wrapper, 'axis-column').exists()).toBe(false);
  });

  it('shows no dividers and no inputs for the single preset (5.2)', () => {
    const { wrapper } = mountEditor({
      basePresetKey: 'single',
      initial: { columnSizes: [100], rowSizes: [100] },
      devices: [],
    });
    expect(find(wrapper, 'divider-tracks').exists()).toBe(false);
    expect(find(wrapper, 'single-note').exists()).toBe(true);
    expect(find(wrapper, 'column-input-0').exists()).toBe(false);
    expect(find(wrapper, 'row-input-0').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid^="column-divider-"]')).toHaveLength(0);
    expect(wrapper.findAll('[data-testid^="row-divider-"]')).toHaveLength(0);
  });
});

describe('DividerEditor — numeric entry (Req 5.4, 5.10)', () => {
  it('applies an in-range value and sets the complementary track so the pair sums to 100 (5.4)', async () => {
    const { wrapper, host } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    const input = get(wrapper, 'column-input-0');
    (input.element as HTMLInputElement).value = '30';
    await input.trigger('change');
    await flushPromises();
    expect(host.dp.columnSizes).toEqual([30, 70]);
  });

  it('flags an out-of-range entry and retains the last valid value (5.10)', async () => {
    const { wrapper, host } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    const input = get(wrapper, 'column-input-0');
    (input.element as HTMLInputElement).value = '5';
    await input.trigger('change');
    await flushPromises();
    // Value is unchanged and the input is flagged invalid.
    expect(host.dp.columnSizes).toEqual([50, 50]);
    expect(find(wrapper, 'column-error-0').exists()).toBe(true);
    expect(get(wrapper, 'column-input-0').attributes('aria-invalid')).toBe('true');
  });

  it('flags a non-numeric/empty entry and retains the last valid value (5.10)', async () => {
    const { wrapper, host } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [40, 60], rowSizes: [100] },
      devices: [],
    });
    const input = get(wrapper, 'column-input-0');
    (input.element as HTMLInputElement).value = '';
    await input.trigger('change');
    await flushPromises();
    expect(host.dp.columnSizes).toEqual([40, 60]);
    expect(find(wrapper, 'column-error-0').exists()).toBe(true);
  });

  it('clears the invalid flag once a valid value is entered (5.10)', async () => {
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    const input = get(wrapper, 'column-input-0');
    (input.element as HTMLInputElement).value = '200';
    await input.trigger('change');
    await flushPromises();
    expect(find(wrapper, 'column-error-0').exists()).toBe(true);
    (input.element as HTMLInputElement).value = '25';
    await input.trigger('change');
    await flushPromises();
    expect(find(wrapper, 'column-error-0').exists()).toBe(false);
  });
});

describe('DividerEditor — spanning presets edit only the split column row Region (Req 5.8)', () => {
  it('exposes one row divider for 1large2small and editing it keeps rowSizes summing to 100', async () => {
    const { wrapper, host } = mountEditor({
      basePresetKey: '1large2small',
      initial: { columnSizes: [50, 50], rowSizes: [50, 50] },
      devices: [],
    });
    // The horizontal divider is a single row divider on the shared rowSizes
    // array (the spanning large slot ignores the internal row line).
    expect(find(wrapper, 'row-divider-0').exists()).toBe(true);
    expect(find(wrapper, 'row-divider-1').exists()).toBe(false);
    const input = get(wrapper, 'row-input-0');
    (input.element as HTMLInputElement).value = '30';
    await input.trigger('change');
    await flushPromises();
    expect(host.dp.rowSizes).toEqual([30, 70]);
    expect(host.dp.rowSizes[0]! + host.dp.rowSizes[1]!).toBe(100);
    // The spanning slot (slot 0) spans both rows unchanged.
    const slot0 = get(wrapper, 'preview-slot-0');
    expect(slot0.attributes('style')).toContain('grid-row: 1 / 3');
  });

  it('exposes one row divider for 2small1large (shared rowSizes model)', () => {
    const { wrapper } = mountEditor({
      basePresetKey: '2small1large',
      initial: { columnSizes: [50, 50], rowSizes: [50, 50] },
      devices: [],
    });
    expect(find(wrapper, 'row-divider-0').exists()).toBe(true);
    // The large slot (slot 2) spans both rows in column 2.
    const slot2 = get(wrapper, 'preview-slot-2');
    expect(slot2.attributes('style')).toContain('grid-row: 1 / 3');
  });
});

describe('DividerEditor — drag updates adjacent tracks (Req 5.3, 5.5, 5.7)', () => {
  it('dragging the column divider snaps/clamps and keeps the pair summing to 100', async () => {
    const { wrapper, host } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    const bar = wrapper.find('.de-axis__bar--column').element as HTMLElement;
    // jsdom returns a zero rect; stub a 100px-wide axis so pointer math maps
    // 1px → 1%.
    bar.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 48, right: 100, bottom: 48 }) as DOMRect;
    const el = get(wrapper, 'column-divider-0').element as HTMLElement;

    dispatchPointer(el, 'pointerdown', { pointerId: 1, clientX: 50, clientY: 0 });
    // Drag to x=32 → raw 32% → snaps to 30 → clamp OK.
    dispatchPointer(el, 'pointermove', { pointerId: 1, clientX: 32, clientY: 0 });
    await flushPromises();
    expect(host.dp.columnSizes[0]! + host.dp.columnSizes[1]!).toBe(100);
    expect(host.dp.columnSizes[0]).toBe(30);
    expect(host.dp.columnSizes[1]).toBe(70);
    dispatchPointer(el, 'pointerup', { pointerId: 1, clientX: 32, clientY: 0 });
  });

  it('holds the divider at the minimum when dragged past the boundary (5.7)', async () => {
    const { wrapper, host } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    const bar = wrapper.find('.de-axis__bar--column').element as HTMLElement;
    bar.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 48, right: 100, bottom: 48 }) as DOMRect;
    const el = get(wrapper, 'column-divider-0').element as HTMLElement;
    dispatchPointer(el, 'pointerdown', { pointerId: 1, clientX: 50, clientY: 0 });
    // Drag far left (x=2 → 2%) — clamps to the 10% minimum, complement 90.
    dispatchPointer(el, 'pointermove', { pointerId: 1, clientX: 2, clientY: 0 });
    await flushPromises();
    expect(host.dp.columnSizes).toEqual([10, 90]);
  });
});

describe('DividerEditor — Preview_Panel & Device_Preview_Selector (Req 6)', () => {
  it('renders the 400×240 default rectangle with no device selected (6.1)', () => {
    const { wrapper } = mountEditor({
      basePresetKey: '2x2',
      initial: { columnSizes: [50, 50], rowSizes: [50, 50] },
      devices: [],
    });
    const rect = get(wrapper, 'preview-rect');
    const style = rect.attributes('style') ?? '';
    // 400×240 scaled by PREVIEW_MAX/width (420/400 clamped to 1.4 → 1.05).
    // width:height ratio stays 400:240 (5:3) regardless of scale.
    const widthMatch = /width:\s*(\d+)px/.exec(style);
    const heightMatch = /height:\s*(\d+)px/.exec(style);
    expect(widthMatch).not.toBeNull();
    expect(heightMatch).not.toBeNull();
    const w = Number(widthMatch![1]);
    const h = Number(heightMatch![1]);
    expect(w / h).toBeCloseTo(400 / 240, 1);
    // Uses the live percentages as fr tracks.
    expect(style).toContain('grid-template-columns: 50fr 50fr');
    expect(style).toContain('grid-template-rows: 50fr 50fr');
  });

  it('lists the Default option plus each device as "name — WxH — orientation" (6.2)', async () => {
    const devices = [
      makeDevice({
        id: 1,
        name: 'Kitchen',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
      }),
      makeDevice({
        id: 2,
        name: 'Hallway',
        resolutionWidth: 480,
        resolutionHeight: 800,
        orientation: 'portrait',
      }),
    ];
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices,
    });
    const options = get(wrapper, 'preview-device-select').findAll('option');
    expect(options.map((o) => o.text())).toEqual([
      'Generic Device',
      'Kitchen — 800×480 — landscape',
      'Hallway — 480×800 — portrait',
    ]);
  });

  it('switching to a device resizes the preview rectangle to its resolution/orientation (6.3)', async () => {
    const devices = [
      makeDevice({
        id: 7,
        name: 'Studio',
        resolutionWidth: 600,
        resolutionHeight: 300,
        orientation: 'landscape',
      }),
    ];
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices,
    });
    const select = get(wrapper, 'preview-device-select');
    (select.element as HTMLSelectElement).value = '7';
    await select.trigger('change');
    await flushPromises();
    const style = get(wrapper, 'preview-rect').attributes('style') ?? '';
    const w = Number(/width:\s*(\d+)px/.exec(style)![1]);
    const h = Number(/height:\s*(\d+)px/.exec(style)![1]);
    expect(w / h).toBeCloseTo(600 / 300, 1);
  });

  it('returning to the Default option restores the 400×240 rectangle (6.4)', async () => {
    const devices = [
      makeDevice({
        id: 7,
        name: 'Studio',
        resolutionWidth: 600,
        resolutionHeight: 300,
        orientation: 'landscape',
      }),
    ];
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices,
    });
    const select = get(wrapper, 'preview-device-select');
    (select.element as HTMLSelectElement).value = '7';
    await select.trigger('change');
    await flushPromises();
    (select.element as HTMLSelectElement).value = '0';
    await select.trigger('change');
    await flushPromises();
    const style = get(wrapper, 'preview-rect').attributes('style') ?? '';
    const w = Number(/width:\s*(\d+)px/.exec(style)![1]);
    const h = Number(/height:\s*(\d+)px/.exec(style)![1]);
    expect(w / h).toBeCloseTo(400 / 240, 1);
  });

  it('previews a device at its physical resolution regardless of the orientation tag', async () => {
    // Mirrors live device 5: an 800×200 physical screen tagged portrait.
    // Resolution describes the real screen; orientation is only a content tag
    // and must NOT transpose the preview — the rectangle stays wide (800×200).
    const devices = [
      makeDevice({
        id: 5,
        name: 'verticale',
        resolutionWidth: 800,
        resolutionHeight: 200,
        orientation: 'portrait',
      }),
    ];
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices,
    });
    const select = get(wrapper, 'preview-device-select');
    (select.element as HTMLSelectElement).value = '5';
    await select.trigger('change');
    await flushPromises();
    const style = get(wrapper, 'preview-rect').attributes('style') ?? '';
    const w = Number(/width:\s*(\d+)px/.exec(style)![1]);
    const h = Number(/height:\s*(\d+)px/.exec(style)![1]);
    // Physical screen is wide → wider than tall; aspect matches 800×200.
    expect(w).toBeGreaterThan(h);
    expect(w / h).toBeCloseTo(800 / 200, 1);
  });

  it('shows slot pixel sizes for a real device, but none for the Generic Device', async () => {
    const devices = [
      makeDevice({
        id: 9,
        name: 'Panel',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
      }),
    ];
    // 2x1 (two equal columns) → each slot is 400×480 on an 800×480 device.
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices,
    });

    // Generic Device is a visual placeholder with no real resolution → no
    // pixel caption, only the slot number.
    expect(find(wrapper, 'preview-slot-px-0').exists()).toBe(false);
    expect(get(wrapper, 'preview-slot-label-0').classes()).toContain(
      'de-preview__label--number-only',
    );

    const select = get(wrapper, 'preview-device-select');
    (select.element as HTMLSelectElement).value = '9';
    await select.trigger('change');
    await flushPromises();

    // A real device shows each slot's actual pixel size.
    expect(get(wrapper, 'preview-slot-px-0').text()).toBe('400×480 px');
    expect(get(wrapper, 'preview-slot-px-1').text()).toBe('400×480 px');
  });

  it('computes slot pixels from the physical resolution (orientation does not transpose)', async () => {
    // Device 5: 800×200 physical screen tagged portrait. The pixel sizes use
    // the real resolution — a 1x3 preset (three equal rows) → each slot is
    // 800 wide × ~67 tall (NOT transposed by the portrait tag).
    const devices = [
      makeDevice({
        id: 5,
        name: 'verticale',
        resolutionWidth: 800,
        resolutionHeight: 200,
        orientation: 'portrait',
      }),
    ];
    const { wrapper } = mountEditor({
      basePresetKey: '1x3',
      initial: { columnSizes: [100], rowSizes: [33.33, 33.33, 33.33] },
      devices,
    });
    const select = get(wrapper, 'preview-device-select');
    (select.element as HTMLSelectElement).value = '5';
    await select.trigger('change');
    await flushPromises();

    // Width = full 800px; height = 33.33% of 200 ≈ 67px.
    expect(get(wrapper, 'preview-slot-px-0').text()).toBe('800×67 px');
  });

  it('adapts the slot label to inline when a slot is too short to stack', async () => {
    // 1x3 with an 80/10/10 split on an 800×480 device: slot 1 is tall (stacked);
    // slots 2 and 3 are thin ~48px rows that would clip a stacked caption, so
    // they switch to an inline label instead.
    const devices = [
      makeDevice({
        id: 9,
        name: 'Panel',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
      }),
    ];
    const { wrapper } = mountEditor({
      basePresetKey: '1x3',
      initial: { columnSizes: [100], rowSizes: [80, 10, 10] },
      devices,
    });
    const select = get(wrapper, 'preview-device-select');
    (select.element as HTMLSelectElement).value = '9';
    await select.trigger('change');
    await flushPromises();

    // Tall slot → stacked (number above caption).
    expect(get(wrapper, 'preview-slot-label-0').classes()).toContain('de-preview__label--stacked');
    // Thin slot → NOT stacked; caption still rendered (inline), not clipped-away.
    const slot1 = get(wrapper, 'preview-slot-label-1');
    expect(slot1.classes()).not.toContain('de-preview__label--stacked');
    expect(find(wrapper, 'preview-slot-px-1').exists()).toBe(true);
  });

  it('presents only the Default option when no devices are enrolled (6.7)', () => {
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      devices: [],
    });
    const options = get(wrapper, 'preview-device-select').findAll('option');
    expect(options).toHaveLength(1);
    expect(options[0]!.text()).toBe('Generic Device');
  });

  it('fetches enrolled devices via listDevices() when none are injected', async () => {
    listDevicesMock.mockResolvedValue([
      makeDevice({
        id: 3,
        name: 'Den',
        resolutionWidth: 1024,
        resolutionHeight: 768,
        orientation: 'landscape',
      }),
    ]);
    const { wrapper } = mountEditor({
      basePresetKey: '2x1',
      initial: { columnSizes: [50, 50], rowSizes: [100] },
      // devices prop omitted → component calls listDevices()
    });
    await flushPromises();
    expect(listDevicesMock).toHaveBeenCalledOnce();
    const options = get(wrapper, 'preview-device-select').findAll('option');
    expect(options.map((o) => o.text())).toEqual(['Generic Device', 'Den — 1024×768 — landscape']);
  });
});

// Note: the layout name field + default-name proposal now live on the host
// page (LayoutCreate/LayoutEdit), not in DividerEditor, so those are covered by
// the view tests rather than here.
