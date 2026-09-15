import { describe, it, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import ImmichForm from './ImmichForm.vue';

/**
 * Component tests for the Immich widget editor form.
 *
 * Validates: Requirements 1.1, 2.1, 3.6, 4.1, 6.3
 *
 * The form exposes buildConfig() via defineExpose; @vue/test-utils surfaces
 * exposed members on wrapper.vm, so we invoke it directly and assert on the
 * emitted Widget_Config and on the conditional visibility of dependent fields.
 */

interface ImmichFormVm {
  buildConfig: () => Record<string, unknown>;
}

function mountForm(initialConfig: Record<string, unknown> = {}) {
  return mount(ImmichForm, {
    props: { initialConfig, widgetId: 1 },
  });
}

// Control-aware value setter. Several fields migrated from native <select>s to
// the reusable control library (AppSegmented / AppSwitch), so the element's tag
// necessarily changed while the data-testid was preserved. This helper
// interacts with whichever control now carries the testid:
//   - AppSegmented (role="radiogroup"): click the option whose data-value matches
//   - AppSwitch (role="switch"): toggle so aria-checked matches the boolean
//   - native input/select: setValue as before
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

describe('ImmichForm', () => {
  describe('buildConfig() emitted keys (Req 1.1, 2.1, 4.1)', () => {
    it('emits the connection, source, layout, fit, position and overlay keys', () => {
      const wrapper = mountForm({
        serverUrl: 'https://immich.example.com',
        apiKey: 'secret-key',
        source: 'memories',
        layout: 'grid_2x2',
        fitMode: 'contain',
        objectPosition: 'top',
        showOverlay: false,
      });

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();

      expect(cfg).toEqual({
        serverUrl: 'https://immich.example.com',
        apiKey: 'secret-key',
        source: 'memories',
        memoriesMode: 'thisDay',
        // memories source emits its no-memories fallback, defaulting to 'none'
        // (localized placeholder) when initialConfig omits it.
        memoriesFallback: 'none',
        layout: 'grid_2x2',
        fitMode: 'contain',
        objectPosition: 'top',
        showOverlay: false,
        // Selection order + photos-only (Req 5.1, 6.1) and overlay styling +
        // content (Req 1.7, 7.6) are always emitted with behavior-preserving
        // defaults so a saved widget round-trips its configuration on edit.
        order: 'random',
        photosOnly: false,
        overlayTypography: {},
        overlayBackgroundColor: '#000000',
        overlayBackgroundOpacity: 0.6,
        overlayContent: { date: true, location: true },
      });
    });

    it('defaults to memories/single/cover/center with no overlay when config is empty', () => {
      const wrapper = mountForm({});

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();

      expect(cfg).toMatchObject({
        serverUrl: '',
        apiKey: '',
        source: 'memories',
        memoriesMode: 'thisDay',
        layout: 'single',
        fitMode: 'cover',
        objectPosition: 'center',
        showOverlay: false,
      });
      // memories source: no albumId, no date range keys
      expect(cfg).not.toHaveProperty('albumId');
      expect(cfg).not.toHaveProperty('dateFrom');
      expect(cfg).not.toHaveProperty('dateTo');
    });

    it('includes albumId only when the source is album', async () => {
      const wrapper = mountForm({});

      // memories -> no albumId
      expect((wrapper.vm as unknown as ImmichFormVm).buildConfig()).not.toHaveProperty('albumId');

      await setValue(wrapper, 'widget-cfg-immich-source', 'album');
      await setValue(wrapper, 'widget-cfg-immich-album', 'album-123');

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg.source).toBe('album');
      expect(cfg.albumId).toBe('album-123');
    });

    it('includes memoriesMode only when the source is memories', async () => {
      const wrapper = mountForm({});

      // memories (default): memoriesMode emitted, defaulting to thisDay
      let cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg.memoriesMode).toBe('thisDay');

      // switch to randomDay
      await setValue(wrapper, 'widget-cfg-immich-memories-mode', 'randomDay');
      cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg.memoriesMode).toBe('randomDay');

      // switch to a non-memories source: memoriesMode no longer emitted
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg).not.toHaveProperty('memoriesMode');
    });

    it('pre-populates memoriesMode from initialConfig', () => {
      const wrapper = mountForm({ source: 'memories', memoriesMode: 'randomDay' });
      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg.memoriesMode).toBe('randomDay');
    });

    it('includes the date range only for favorites/album sources', async () => {
      const wrapper = mountForm({});

      // memories: date range ignored even if we set the underlying refs via album,
      // then switch back. Start with favorites and set dates.
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      await setValue(wrapper, 'widget-cfg-immich-date-from', '2023-01-01');
      await setValue(wrapper, 'widget-cfg-immich-date-to', '2023-12-31');

      let cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg.dateFrom).toBe('2023-01-01');
      expect(cfg.dateTo).toBe('2023-12-31');

      // Switch back to memories: the date range is no longer emitted (Req 3.4/3.5)
      await setValue(wrapper, 'widget-cfg-immich-source', 'memories');
      cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg).not.toHaveProperty('dateFrom');
      expect(cfg).not.toHaveProperty('dateTo');
    });

    it('pre-populates fields from initialConfig on edit (Req 1.4)', () => {
      const wrapper = mountForm({
        serverUrl: 'https://photos.local',
        apiKey: 'edit-key',
        source: 'album',
        albumId: 'abc-789',
        dateFrom: '2022-06-01',
        dateTo: '2022-06-30',
        layout: 'two_vertical',
        fitMode: 'fill',
        objectPosition: 'bottom',
        showOverlay: true,
      });

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(cfg).toEqual({
        serverUrl: 'https://photos.local',
        apiKey: 'edit-key',
        source: 'album',
        albumId: 'abc-789',
        dateFrom: '2022-06-01',
        dateTo: '2022-06-30',
        layout: 'two_vertical',
        fitMode: 'fill',
        objectPosition: 'bottom',
        showOverlay: true,
        // initialConfig omits the new keys, so buildConfig() falls back to the
        // behavior-preserving defaults (Req 5.1, 6.1, 1.7, 7.6).
        order: 'random',
        photosOnly: false,
        overlayTypography: {},
        overlayBackgroundColor: '#000000',
        overlayBackgroundOpacity: 0.6,
        overlayContent: { date: true, location: true },
      });
    });
  });

  describe('conditional field visibility (Req 2.4, 3.4, 3.5, 6.3)', () => {
    it('shows the album ID field only when source is album', async () => {
      const wrapper = mountForm({});
      const albumSelector = '[data-testid="widget-cfg-immich-album"]';

      expect(wrapper.find(albumSelector).exists()).toBe(false);

      await setValue(wrapper, 'widget-cfg-immich-source', 'album');
      expect(wrapper.find(albumSelector).exists()).toBe(true);

      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      expect(wrapper.find(albumSelector).exists()).toBe(false);
    });

    it('shows the memories mode select only when source is memories', async () => {
      const wrapper = mountForm({});
      const modeSelector = '[data-testid="widget-cfg-immich-memories-mode"]';

      // memories (default): visible
      expect(wrapper.find(modeSelector).exists()).toBe(true);

      // favorites: hidden
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      expect(wrapper.find(modeSelector).exists()).toBe(false);

      // album: hidden
      await setValue(wrapper, 'widget-cfg-immich-source', 'album');
      expect(wrapper.find(modeSelector).exists()).toBe(false);
    });

    it('shows the date inputs for favorites and album but not memories', async () => {
      const wrapper = mountForm({});
      const fromSelector = '[data-testid="widget-cfg-immich-date-from"]';
      const toSelector = '[data-testid="widget-cfg-immich-date-to"]';

      // memories (default): hidden
      expect(wrapper.find(fromSelector).exists()).toBe(false);
      expect(wrapper.find(toSelector).exists()).toBe(false);

      // favorites: visible
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      expect(wrapper.find(fromSelector).exists()).toBe(true);
      expect(wrapper.find(toSelector).exists()).toBe(true);

      // album: visible
      await setValue(wrapper, 'widget-cfg-immich-source', 'album');
      expect(wrapper.find(fromSelector).exists()).toBe(true);
      expect(wrapper.find(toSelector).exists()).toBe(true);
    });

    it('disables the overlay toggle when layout is not single (Req 6.3)', async () => {
      const wrapper = mountForm({});
      const overlay = () =>
        wrapper.get('[data-testid="widget-cfg-immich-overlay"]').element as HTMLInputElement;

      // single (default): enabled
      expect(overlay().disabled).toBe(false);

      // non-single layout: disabled
      await setValue(wrapper, 'widget-cfg-immich-layout', 'two_horizontal');
      expect(overlay().disabled).toBe(true);

      // and a help text explains the overlay applies only to single
      const help = wrapper.get('[data-testid="widget-cfg-immich-overlay-help"]');
      expect(help.text().toLowerCase()).toContain('single');
    });
  });

  describe('from > to validation blocks save (Req 3.6)', () => {
    it('throws from buildConfig and surfaces an inline message when start is after end', async () => {
      const wrapper = mountForm({});

      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      await setValue(wrapper, 'widget-cfg-immich-date-from', '2023-12-31');
      await setValue(wrapper, 'widget-cfg-immich-date-to', '2023-01-01');

      expect(() => (wrapper.vm as unknown as ImmichFormVm).buildConfig()).toThrow(
        /start date must be on or before the end date/i,
      );

      const error = wrapper.get('[data-testid="widget-cfg-immich-date-error"]');
      expect(error.text()).toMatch(/start date must be on or before the end date/i);
    });

    it('does not throw when the range is valid or open-ended', async () => {
      const wrapper = mountForm({});
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');

      // valid ordered range
      await setValue(wrapper, 'widget-cfg-immich-date-from', '2023-01-01');
      await setValue(wrapper, 'widget-cfg-immich-date-to', '2023-12-31');
      expect(() => (wrapper.vm as unknown as ImmichFormVm).buildConfig()).not.toThrow();

      // open-ended (only from set)
      await setValue(wrapper, 'widget-cfg-immich-date-to', '');
      expect(() => (wrapper.vm as unknown as ImmichFormVm).buildConfig()).not.toThrow();
    });

    it('ignores an inverted range when the source is memories (range not applicable)', async () => {
      // Set an inverted range under favorites, then switch to memories: since the
      // date range no longer applies, save must not be blocked.
      const wrapper = mountForm({});
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      await setValue(wrapper, 'widget-cfg-immich-date-from', '2023-12-31');
      await setValue(wrapper, 'widget-cfg-immich-date-to', '2023-01-01');
      await setValue(wrapper, 'widget-cfg-immich-source', 'memories');

      expect(() => (wrapper.vm as unknown as ImmichFormVm).buildConfig()).not.toThrow();
    });
  });

  /**
   * Contract-valid payload assertions for Batch 4c — ImmichForm (Task 11.2).
   *
   * Property 4 (Control value contract round-trips — Validates: Requirements
   * 6.5, 7.3): the migrated controls emit the correct value TYPE/enum, and the
   * config that buildConfig() hands to the WidgetFormShell payload preserves the
   * value-type/enum contract the backend accepts. The assertion is about
   * types/enums being preserved (backend-accepted), NOT byte-for-byte identity.
   *
   * Migrated controls (Task 11.1):
   *   source / order / layout / fitMode → AppSegmented → string enums
   *   photosOnly / showOverlay / overlay date / overlay location → AppSwitch → boolean
   *   memoriesMode / memoriesFallback / objectPosition → AppSelect → string enums
   *   overlayBackgroundOpacity → native number input → number
   */
  describe('contract-valid payload (Batch 4c, Property 4 — Req 6.5, 7.3, 9.3)', () => {
    it('AppSegmented controls emit their string enums (source/order/layout/fitMode)', async () => {
      const wrapper = mountForm({});

      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      await setValue(wrapper, 'widget-cfg-immich-order', 'newest');
      await setValue(wrapper, 'widget-cfg-immich-layout', 'grid_2x2');
      await setValue(wrapper, 'widget-cfg-immich-fit', 'contain');

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();

      // Types/enums preserved, drawn from the backend-accepted unions.
      expect(typeof cfg.source).toBe('string');
      expect(['memories', 'favorites', 'album']).toContain(cfg.source);
      expect(cfg.source).toBe('favorites');

      expect(typeof cfg.order).toBe('string');
      expect(['random', 'newest', 'oldest']).toContain(cfg.order);
      expect(cfg.order).toBe('newest');

      expect(typeof cfg.layout).toBe('string');
      expect(['single', 'two_vertical', 'two_horizontal', 'grid_2x2']).toContain(cfg.layout);
      expect(cfg.layout).toBe('grid_2x2');

      expect(typeof cfg.fitMode).toBe('string');
      expect(['cover', 'contain', 'fill']).toContain(cfg.fitMode);
      expect(cfg.fitMode).toBe('contain');
    });

    it('AppSelect controls emit their string enums (memoriesMode/fallback, objectPosition)', async () => {
      const wrapper = mountForm({});

      // memories source (default) keeps mode + fallback selects visible.
      await setValue(wrapper, 'widget-cfg-immich-memories-mode', 'randomDay');
      await setValue(wrapper, 'widget-cfg-immich-memories-fallback', 'favorites');
      await setValue(wrapper, 'widget-cfg-immich-position', 'top');

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();

      expect(typeof cfg.memoriesMode).toBe('string');
      expect(['thisDay', 'randomDay']).toContain(cfg.memoriesMode);
      expect(cfg.memoriesMode).toBe('randomDay');

      expect(typeof cfg.memoriesFallback).toBe('string');
      expect(['none', 'randomDay', 'favorites', 'album']).toContain(cfg.memoriesFallback);
      expect(cfg.memoriesFallback).toBe('favorites');

      expect(typeof cfg.objectPosition).toBe('string');
      expect(['center', 'top', 'bottom', 'left', 'right']).toContain(cfg.objectPosition);
      expect(cfg.objectPosition).toBe('top');
    });

    it('AppSwitch controls emit booleans (photosOnly, showOverlay, overlay date/location)', async () => {
      // Start from an empty config (single layout so the overlay toggle is enabled)
      // and flip every boolean switch, then assert the emitted types are boolean.
      const wrapper = mountForm({});

      await setValue(wrapper, 'widget-cfg-immich-photos-only', true);
      await setValue(wrapper, 'widget-cfg-immich-overlay', true);
      // Enabling the overlay reveals the date/location content switches (both
      // default true); flip them off so we exercise the toggle, not just defaults.
      await setValue(wrapper, 'widget-cfg-immich-overlay-content-date', false);
      await setValue(wrapper, 'widget-cfg-immich-overlay-content-location', false);

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();

      expect(typeof cfg.photosOnly).toBe('boolean');
      expect(cfg.photosOnly).toBe(true);

      expect(typeof cfg.showOverlay).toBe('boolean');
      expect(cfg.showOverlay).toBe(true);

      const overlayContent = cfg.overlayContent as { date: unknown; location: unknown };
      expect(typeof overlayContent.date).toBe('boolean');
      expect(typeof overlayContent.location).toBe('boolean');
      expect(overlayContent.date).toBe(false);
      expect(overlayContent.location).toBe(false);

      // overlayBackgroundOpacity stays numeric across the round-trip.
      expect(typeof cfg.overlayBackgroundOpacity).toBe('number');
    });

    it('overlayBackgroundOpacity stays a number after editing the native number input', async () => {
      // Overlay controls are only rendered when the overlay is enabled on a
      // single layout, so enable it first, then edit the numeric opacity input.
      const wrapper = mountForm({});
      await setValue(wrapper, 'widget-cfg-immich-overlay', true);
      await setValue(wrapper, 'widget-cfg-immich-overlay-bg-opacity', '0.3');

      const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
      expect(typeof cfg.overlayBackgroundOpacity).toBe('number');
      expect(cfg.overlayBackgroundOpacity).toBe(0.3);
    });

    it('Property 4: any chosen source/layout/fit enum round-trips as the correct string enum', async () => {
      // The enum input space is small and fully enumerable, so we exhaust the
      // representative segmented enums rather than mounting hundreds of times.
      const sources = ['memories', 'favorites', 'album'] as const;
      const layouts = ['single', 'two_vertical', 'two_horizontal', 'grid_2x2'] as const;
      const fits = ['cover', 'contain', 'fill'] as const;

      for (const source of sources) {
        for (const layout of layouts) {
          for (const fit of fits) {
            const wrapper = mountForm({});
            await setValue(wrapper, 'widget-cfg-immich-source', source);
            await setValue(wrapper, 'widget-cfg-immich-layout', layout);
            await setValue(wrapper, 'widget-cfg-immich-fit', fit);

            const cfg = (wrapper.vm as unknown as ImmichFormVm).buildConfig();
            expect(cfg.source).toBe(source);
            expect(cfg.layout).toBe(layout);
            expect(cfg.fitMode).toBe(fit);
            expect(typeof cfg.source).toBe('string');
            expect(typeof cfg.layout).toBe('string');
            expect(typeof cfg.fitMode).toBe('string');
            wrapper.unmount();
          }
        }
      }
    });
  });
});
