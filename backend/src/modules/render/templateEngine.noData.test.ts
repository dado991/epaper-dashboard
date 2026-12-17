import { describe, expect, it } from 'vitest';
import { renderDashboardHtml, type RenderDashboardInput } from './templateEngine.js';

/**
 * A remote widget that was never fetched has no stored data. Dashboard previews
 * and thumbnails never fetch, so such a slot used to show the generic
 * "Render error". It now explains that the first fetch has not happened yet.
 */

function input(overrides: Partial<RenderDashboardInput> = {}): RenderDashboardInput {
  return {
    dashboardId: 1,
    layoutTemplate: 'single',
    resolutionWidth: 800,
    resolutionHeight: 480,
    slots: [],
    ...overrides,
  };
}

const WEATHER_CONFIG = { provider: 'openmeteo', lat: 43.8, lon: 10.5 };

describe('slot of a remote widget with no data yet', () => {
  it('shows the "no data yet" explanation instead of "Render error"', () => {
    const html = renderDashboardHtml(
      input({
        slots: [{ slotIndex: 0, widgetType: 'weather', config: WEATHER_CONFIG, data: null }],
      }),
    );
    expect(html).toContain('No data yet. Assign this dashboard to a device for the first fetch.');
    expect(html).toContain('slot-no-data');
    expect(html).not.toContain('Render error');
  });

  it('treats undefined data the same way', () => {
    const html = renderDashboardHtml(
      input({
        slots: [{ slotIndex: 0, widgetType: 'finance', config: {}, data: undefined }],
      }),
    );
    expect(html).toContain('No data yet.');
  });

  it('is translated to Italian', () => {
    const html = renderDashboardHtml(
      input({
        language: 'it',
        slots: [{ slotIndex: 0, widgetType: 'weather', config: WEATHER_CONFIG, data: null }],
      }),
    );
    expect(html).toContain('Ancora nessun dato.');
    expect(html).not.toContain('No data yet');
  });

  it('escapes the text (no raw markup from the strings reaches the page)', () => {
    const html = renderDashboardHtml(
      input({
        slots: [{ slotIndex: 0, widgetType: 'weather', config: WEATHER_CONFIG, data: null }],
      }),
    );
    const slot = /<div class="slot-error slot-no-data">([^<]*)<\/div>/.exec(html);
    expect(slot?.[1]).toBeDefined();
  });

  it('keeps "Render error" when data exists but is malformed', () => {
    const html = renderDashboardHtml(
      input({
        slots: [{ slotIndex: 0, widgetType: 'weather', config: WEATHER_CONFIG, data: {} }],
      }),
    );
    expect(html).toContain('Render error');
    expect(html).not.toContain('No data yet');
  });

  it('does not apply to widgets that compute their data at render time', () => {
    const html = renderDashboardHtml(
      input({
        slots: [
          {
            slotIndex: 0,
            widgetType: 'static_text',
            config: { text: 'hello' },
            data: { text: 'hello' },
          },
        ],
      }),
    );
    expect(html).toContain('hello');
    expect(html).not.toContain('No data yet');
  });
});
