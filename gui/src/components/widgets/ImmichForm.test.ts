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

async function setValue(
  wrapper: VueWrapper,
  testId: string,
  value: string | boolean,
) {
  const el = wrapper.get(`[data-testid="${testId}"]`);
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
      expect((wrapper.vm as unknown as ImmichFormVm).buildConfig()).not.toHaveProperty(
        'albumId',
      );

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
        wrapper.get('[data-testid="widget-cfg-immich-overlay"]')
          .element as HTMLInputElement;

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
      expect(() =>
        (wrapper.vm as unknown as ImmichFormVm).buildConfig(),
      ).not.toThrow();

      // open-ended (only from set)
      await setValue(wrapper, 'widget-cfg-immich-date-to', '');
      expect(() =>
        (wrapper.vm as unknown as ImmichFormVm).buildConfig(),
      ).not.toThrow();
    });

    it('ignores an inverted range when the source is memories (range not applicable)', async () => {
      // Set an inverted range under favorites, then switch to memories: since the
      // date range no longer applies, save must not be blocked.
      const wrapper = mountForm({});
      await setValue(wrapper, 'widget-cfg-immich-source', 'favorites');
      await setValue(wrapper, 'widget-cfg-immich-date-from', '2023-12-31');
      await setValue(wrapper, 'widget-cfg-immich-date-to', '2023-01-01');
      await setValue(wrapper, 'widget-cfg-immich-source', 'memories');

      expect(() =>
        (wrapper.vm as unknown as ImmichFormVm).buildConfig(),
      ).not.toThrow();
    });
  });
});
