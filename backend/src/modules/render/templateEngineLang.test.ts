/**
 * Property test for the root `<html lang>` attribute emitted by the template
 * engine.
 *
 * Feature: widget-dashboard-localization, Property 15: HTML lang attribute
 * reflects the configured language.
 *
 * Validates: Requirements 10.1, 10.2
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import { renderDashboardHtml, type RenderDashboardInput } from './templateEngine.js';

/**
 * Mirrors the engine's `escapeHtmlAttr` (double-quoted attribute escaping):
 * `&`, `<`, `>`, and `"` are entity-encoded.
 */
function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Builds a minimal valid dashboard input, optionally with a language. */
function makeInput(language?: string): RenderDashboardInput {
  return {
    dashboardId: 1,
    layoutTemplate: 'single',
    resolutionWidth: 800,
    resolutionHeight: 480,
    slots: [],
    ...(language !== undefined ? { language } : {}),
  };
}

describe('renderDashboardHtml — html lang attribute (Property 15)', () => {
  it('sets <html lang="{language}"> for any configured language', () => {
    fc.assert(
      fc.property(fc.string(), (language) => {
        const html = renderDashboardHtml(makeInput(language));
        const expected = `<html lang="${escapeHtmlAttr(language)}">`;
        expect(html).toContain(expected);
      }),
      { numRuns: 200 },
    );
  });

  it('defaults to <html lang="en"> when no language is provided', () => {
    const html = renderDashboardHtml(makeInput());
    expect(html).toContain('<html lang="en">');
  });
});
