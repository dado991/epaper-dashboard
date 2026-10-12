import { describe, expect, it } from 'vitest';
import type { WidgetRow } from './format.js';
import {
  DEFAULT_SECRET_MODE,
  isSecretMode,
  secretFieldsFor,
  stripWidgetSecrets,
} from './secrets.js';

function widget(id: number, type: string, config: Record<string, unknown>): WidgetRow {
  return {
    id,
    name: `w${id}`,
    type,
    config: JSON.stringify(config),
    minFetchIntervalSeconds: 10800,
    lastFetchedAt: null,
    lastDataJson: null,
    lastFetchStatus: null,
    lastSuccessAt: null,
    nextRetryAt: null,
    fetchErrorCount: 0,
  };
}

describe('secret mode helpers', () => {
  it('default mode is strip', () => {
    expect(DEFAULT_SECRET_MODE).toBe('strip');
  });

  it('isSecretMode accepts the three known modes and rejects others', () => {
    expect(isSecretMode('strip')).toBe(true);
    expect(isSecretMode('encrypt')).toBe(true);
    expect(isSecretMode('include')).toBe(true);
    expect(isSecretMode('nope')).toBe(false);
    expect(isSecretMode(undefined)).toBe(false);
    expect(isSecretMode(2)).toBe(false);
  });

  it('secretFieldsFor returns the credential keys per provider and [] for others', () => {
    expect(secretFieldsFor('finance')).toEqual(['apiKey']);
    expect(secretFieldsFor('weather')).toEqual(['apiKey']);
    expect(secretFieldsFor('immich')).toEqual(['apiKey']);
    expect(secretFieldsFor('home_assistant')).toEqual(['token']);
    expect(secretFieldsFor('google_calendar')).toEqual(['icsUrl']);
    expect(secretFieldsFor('static_text')).toEqual([]);
    expect(secretFieldsFor('unknown_type')).toEqual([]);
  });
});

describe('stripWidgetSecrets', () => {
  it('blanks known secret fields and reports each stripped pair', () => {
    const widgets = [
      widget(1, 'finance', { apiKey: 'secret-key', holdings: [{ symbol: 'AAPL' }] }),
      widget(2, 'home_assistant', { baseUrl: 'http://ha', token: 'llat-xyz', entities: [] }),
      widget(3, 'google_calendar', { icsUrl: 'https://cal/private.ics', maxEvents: 5 }),
    ];

    const { widgets: out, stripped } = stripWidgetSecrets(widgets);

    expect(JSON.parse(out[0]!.config).apiKey).toBe('');
    expect(JSON.parse(out[0]!.config).holdings).toEqual([{ symbol: 'AAPL' }]);
    expect(JSON.parse(out[1]!.config).token).toBe('');
    expect(JSON.parse(out[2]!.config).icsUrl).toBe('');

    expect(stripped).toEqual([
      { widgetId: 1, widgetType: 'finance', field: 'apiKey' },
      { widgetId: 2, widgetType: 'home_assistant', field: 'token' },
      { widgetId: 3, widgetType: 'google_calendar', field: 'icsUrl' },
    ]);
  });

  it('does not mutate the input rows', () => {
    const widgets = [widget(1, 'finance', { apiKey: 'secret-key', holdings: [] })];
    const before = widgets[0]!.config;
    stripWidgetSecrets(widgets);
    expect(widgets[0]!.config).toBe(before);
    expect(JSON.parse(widgets[0]!.config).apiKey).toBe('secret-key');
  });

  it('ignores widgets with no secret, empty secret, or unparseable config', () => {
    const widgets = [
      widget(1, 'static_text', { text: 'hi' }),
      widget(2, 'finance', { apiKey: '', holdings: [] }), // empty => nothing to strip
      { ...widget(3, 'finance', {}), config: 'not json' },
    ];
    const { widgets: out, stripped } = stripWidgetSecrets(widgets);
    expect(stripped).toEqual([]);
    // Unchanged references for untouched rows.
    expect(out[0]).toBe(widgets[0]);
    expect(out[1]).toBe(widgets[1]);
    expect(out[2]).toBe(widgets[2]);
  });
});
