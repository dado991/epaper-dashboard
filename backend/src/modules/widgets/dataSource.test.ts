/**
 * Provider data-policy table (Requirement 1.2, Phase 1 task 1.9).
 *
 * The authoritative static / computed / remote distinction lives on each
 * provider and is surfaced through `classifyDataSource` /
 * `resolveProviderDataPolicy`. This test locks in the policy for all ten
 * registered providers, INCLUDING the config-dependent `static_image` provider
 * whose mode switches the policy (upload → static, url → remote).
 *
 * It also asserts the two consumers agree (`classifyDataSource` is a thin
 * wrapper over `resolveProviderDataPolicy`) and that the unknown-type safe
 * default is `remote`.
 */

import { describe, expect, it } from 'vitest';
import { classifyDataSource, type WidgetDataSource } from './dataSource.js';
import { getRegisteredTypes, resolveProviderDataPolicy } from './providers/index.js';

interface PolicyCase {
  name: string;
  type: string;
  config: unknown;
  expected: WidgetDataSource;
}

/**
 * One row per provider type. `static_image` appears twice because its policy is
 * config-derived: upload mode (and the unset/default mode) is `static`, url mode
 * is `remote`.
 */
const POLICY_TABLE: PolicyCase[] = [
  { name: 'static_text', type: 'static_text', config: { text: 'hi' }, expected: 'static' },
  {
    name: 'static_image (upload mode)',
    type: 'static_image',
    config: { imageSourceMode: 'upload', src: '/data/widget-images/1.png' },
    expected: 'static',
  },
  {
    name: 'static_image (default/unset mode)',
    type: 'static_image',
    config: {},
    expected: 'static',
  },
  {
    name: 'static_image (url mode)',
    type: 'static_image',
    config: { imageSourceMode: 'url', sourceUrl: 'https://example.com/a.png' },
    expected: 'remote',
  },
  { name: 'datetime', type: 'datetime', config: {}, expected: 'computed' },
  {
    name: 'countdown',
    type: 'countdown',
    config: { targetDate: '2030-01-01' },
    expected: 'computed',
  },
  { name: 'world_clocks', type: 'world_clocks', config: {}, expected: 'computed' },
  {
    name: 'google_calendar',
    type: 'google_calendar',
    config: { icsUrl: 'https://example.com/x.ics' },
    expected: 'remote',
  },
  { name: 'weather', type: 'weather', config: { provider: 'met' }, expected: 'remote' },
  { name: 'finance', type: 'finance', config: { symbols: ['AAPL'] }, expected: 'remote' },
  { name: 'immich', type: 'immich', config: { baseUrl: 'http://immich' }, expected: 'remote' },
  {
    name: 'home_assistant',
    type: 'home_assistant',
    config: { baseUrl: 'http://ha' },
    expected: 'remote',
  },
];

describe('provider data-policy table (Req 1.2)', () => {
  it.each(POLICY_TABLE)('$name → $expected', ({ type, config, expected }) => {
    expect(resolveProviderDataPolicy(type, config)).toBe(expected);
    // classifyDataSource is the single source of truth used by the rest of the
    // backend/GUI; it must agree with the registry resolver.
    expect(classifyDataSource(type, config)).toBe(expected);
  });

  it('covers every registered provider type', () => {
    const covered = new Set(POLICY_TABLE.map((c) => c.type));
    const registered = getRegisteredTypes();
    // Exactly the ten built-in providers are expected; the table must cover
    // each one so a new provider added without a policy row fails this test.
    expect(registered).toHaveLength(10);
    for (const type of registered) {
      expect(covered.has(type)).toBe(true);
    }
  });

  it('switches static_image policy on imageSourceMode (upload ↔ url)', () => {
    expect(classifyDataSource('static_image', { imageSourceMode: 'upload' })).toBe('static');
    expect(classifyDataSource('static_image', { imageSourceMode: 'url' })).toBe('remote');
  });

  it('defaults an unknown widget type to remote (safe default)', () => {
    expect(classifyDataSource('does_not_exist', {})).toBe('remote');
    expect(resolveProviderDataPolicy('does_not_exist', {})).toBe('remote');
  });
});
