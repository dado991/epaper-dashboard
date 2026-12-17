/**
 * Live headless responsive + contrast verification harness (spec gui-refactor, task 15.5).
 *
 * Drives a headless Chromium (Playwright) across phone/tablet/desktop viewports
 * against the running dev stack and verifies the corrected document-scroll model
 * from design §7:
 *
 *   BLOCKING (fails the run, exit non-zero):
 *     1. No horizontal document overflow: document.scrollWidth <= innerWidth (+1px).
 *     2. Single document scroller: the main `.content-area` is NOT a nested
 *        overflow-y:auto/scroll box, and document.body overflow is not 'hidden',
 *        so document.scrollingElement.scrollHeight reflects full page content
 *        (browser full-page capture / in-page find / anchor nav work).
 *
 *   ADVISORY (reported only, never fails the run):
 *     3. WCAG contrast spot-check of representative text-on-background element
 *        pairs, in BOTH light and dark themes, warning below the ~AA 4.5:1 goal.
 *
 * Read-only: this harness only navigates and issues GETs. It never creates,
 * edits, or deletes anything.
 *
 * Requirements: 4.1, 4.3, 4.4 (blocking scroll model), 3.3, 3.4 (advisory contrast).
 *
 * Prerequisites:
 *   - The agent stack must be running (`npm run agent:up` from the repo root,
 *     auth disabled), serving the built GUI at http://127.0.0.1:18080. Seed it
 *     (`npm run agent:seed`) so the edit views have entities to open. Override
 *     the target with BASE_URL, e.g. the dev stack:
 *       BASE_URL=http://localhost:8080 node gui/e2e/responsive-scroll.harness.mjs
 *
 * Usage: `npm run verify:responsive` (from the gui workspace).
 */

import { chromium } from 'playwright';

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:18080';

const VIEWPORTS = [
  { name: 'phone', width: 375, height: 667 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1280, height: 800 },
];

// Static routes that always exist (auth is disabled in the agent stack). Note the
// device list lives at '/', matching gui/src/router.ts.
const STATIC_ROUTES = [
  '/',
  '/widgets',
  '/dashboards',
  '/events',
  '/settings',
  '/setup',
  '/login',
  '/devices/new',
  '/widgets/new',
  '/dashboards/new',
  '/layouts',
  '/layouts/new',
  '/layouts/new/2x2',
];

/** Discover one entity id per collection so we can exercise the edit views. */
async function discoverEditRoutes() {
  const routes = [];
  const lookups = [
    { api: '/api/widgets', edit: (id) => `/widgets/${id}/edit` },
    { api: '/api/dashboards', edit: (id) => `/dashboards/${id}/edit` },
    { api: '/api/devices', edit: (id) => `/devices/${id}/edit` },
  ];
  for (const { api, edit } of lookups) {
    try {
      const res = await fetch(`${BASE_URL}${api}`);
      if (!res.ok) continue;
      const items = await res.json();
      if (Array.isArray(items) && items.length > 0 && items[0]?.id != null) {
        routes.push(edit(items[0].id));
      }
    } catch {
      // Non-fatal: skip this edit view if discovery fails.
    }
  }
  // Every widget type has its own form, so exercise one widget of each type,
  // plus the first custom layout (built-in layouts have no editor).
  try {
    const res = await fetch(`${BASE_URL}/api/widgets`);
    const widgets = res.ok ? await res.json() : [];
    const seenTypes = new Set();
    for (const w of Array.isArray(widgets) ? widgets : []) {
      if (w?.id != null && !seenTypes.has(w.type)) {
        seenTypes.add(w.type);
        routes.push(`/widgets/${w.id}/edit`);
      }
    }
  } catch {
    // Non-fatal.
  }
  try {
    const res = await fetch(`${BASE_URL}/api/layouts`);
    const layouts = res.ok ? await res.json() : [];
    const custom = Array.isArray(layouts) ? layouts.find((l) => !l.readOnly) : undefined;
    if (custom?.id != null) routes.push(`/layouts/${custom.id}/edit`);
  } catch {
    // Non-fatal.
  }
  return [...new Set(routes)];
}

/** Relative luminance per WCAG 2.x. */
function relativeLuminance([r, g, b]) {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Parse an rgb()/rgba() string into [r,g,b]; returns null if not opaque/parseable. */
function parseRgb(str) {
  if (!str) return null;
  const m = str.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const parts = m[1].split(',').map((p) => parseFloat(p.trim()));
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return null;
  // Treat fully-transparent samples as unusable for a spot-check.
  if (parts.length >= 4 && parts[3] === 0) return null;
  return [parts[0], parts[1], parts[2]];
}

/**
 * Sample a handful of representative text-on-background element pairs on the page
 * and return their computed colors for advisory contrast scoring.
 */
async function sampleContrastPairs(page) {
  return page.evaluate(() => {
    const selectors = ['body', '.btn', '.card', '.nav-item', 'h1', 'h2', 'a', 'label'];
    const results = [];

    // Walk up the ancestor chain to find the first non-transparent background.
    function effectiveBg(el) {
      let node = el;
      while (node && node !== document.documentElement) {
        const cs = getComputedStyle(node);
        const bg = cs.backgroundColor;
        if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') return bg;
        node = node.parentElement;
      }
      const rootCs = getComputedStyle(document.documentElement);
      return rootCs.backgroundColor;
    }

    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue; // not visible
      const cs = getComputedStyle(el);
      results.push({
        selector: sel,
        color: cs.color,
        background: effectiveBg(el),
      });
    }
    return results;
  });
}

/** Advisory contrast pass for the current theme; returns findings (never throws). */
async function advisoryContrast(page, themeLabel) {
  const pairs = await sampleContrastPairs(page);
  const findings = [];
  for (const p of pairs) {
    const fg = parseRgb(p.color);
    const bg = parseRgb(p.background);
    if (!fg || !bg) continue;
    const ratio = contrastRatio(fg, bg);
    findings.push({
      theme: themeLabel,
      selector: p.selector,
      ratio,
      fg: p.color,
      bg: p.background,
    });
    if (ratio < 4.5) {
      console.warn(
        `  [advisory] ${themeLabel} contrast ${ratio.toFixed(2)}:1 for "${p.selector}" ` +
          `(text ${p.color} on ${p.background}) is below the ~AA 4.5:1 goal`,
      );
    }
  }
  return findings;
}

/** Blocking checks for a single view at a single viewport. */
async function checkView(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const scrollWidth = doc.scrollWidth;
    const innerWidth = window.innerWidth;
    const horizontalOverflow = scrollWidth > innerWidth + 1;

    const bodyOverflow = getComputedStyle(document.body).overflow;
    const bodyOverflowY = getComputedStyle(document.body).overflowY;
    const bodyHidden = bodyOverflow === 'hidden' || bodyOverflowY === 'hidden';

    // The main content must not be a nested overflow scroller.
    const content = document.querySelector('.content-area');
    let contentNestedScroller = false;
    let contentOverflowY = null;
    if (content) {
      contentOverflowY = getComputedStyle(content).overflowY;
      contentNestedScroller = contentOverflowY === 'auto' || contentOverflowY === 'scroll';
    }

    return {
      scrollWidth,
      innerWidth,
      horizontalOverflow,
      bodyHidden,
      bodyOverflow,
      contentOverflowY,
      contentNestedScroller,
      scrollingElementHeight: document.scrollingElement
        ? document.scrollingElement.scrollHeight
        : null,
    };
  });
}

async function main() {
  const editRoutes = await discoverEditRoutes();
  const routes = [...STATIC_ROUTES, ...editRoutes];

  console.log(`Responsive/scroll verification against ${BASE_URL}`);
  console.log(`Routes: ${routes.join(', ')}`);
  if (editRoutes.length === 0) {
    console.log('No entities found for edit views; edit routes skipped.');
  }
  console.log('');

  const browser = await chromium.launch({ headless: true });
  const results = [];
  const advisoryFindings = [];
  let hardFailures = 0;

  try {
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = await context.newPage();

      for (const route of routes) {
        const url = `${BASE_URL}${route}`;
        const row = { route, viewport: viewport.name, pass: true, notes: [] };
        try {
          await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 });
          // Give SPA content a moment to mount/route.
          await page.waitForTimeout(400);

          const m = await checkView(page);

          if (m.horizontalOverflow) {
            row.pass = false;
            row.notes.push(`H-overflow: scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}`);
          }
          if (m.bodyHidden) {
            row.pass = false;
            row.notes.push(`body overflow hidden (${m.bodyOverflow})`);
          }
          if (m.contentNestedScroller) {
            row.pass = false;
            row.notes.push(`.content-area is nested scroller (overflow-y:${m.contentOverflowY})`);
          }

          if (!row.pass) hardFailures += 1;
        } catch (err) {
          row.pass = false;
          row.notes.push(`navigation error: ${err.message}`);
          hardFailures += 1;
        }
        results.push(row);
      }

      // Advisory contrast pass (both themes) on the desktop viewport only — one
      // representative pass is enough for a non-blocking spot-check.
      if (viewport.name === 'desktop') {
        // Light theme (default).
        await page.goto(`${BASE_URL}/settings`, { waitUntil: 'networkidle', timeout: 20000 });
        await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
        await page.waitForTimeout(200);
        advisoryFindings.push(...(await advisoryContrast(page, 'light')));

        // Dark theme — set the attribute the app uses; advisory only.
        await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
        await page.waitForTimeout(200);
        advisoryFindings.push(...(await advisoryContrast(page, 'dark')));
      }

      await context.close();
    }
  } finally {
    await browser.close();
  }

  // --- Report: PASS/FAIL table ---
  console.log('\n=== BLOCKING: responsive + scroll model ===');
  const routeWidth = Math.max(...results.map((r) => r.route.length), 'route'.length);
  console.log(`${'route'.padEnd(routeWidth)}  ${'viewport'.padEnd(8)}  result  notes`);
  for (const r of results) {
    const status = r.pass ? 'PASS' : 'FAIL';
    console.log(
      `${r.route.padEnd(routeWidth)}  ${r.viewport.padEnd(8)}  ${status.padEnd(6)}  ${r.notes.join('; ')}`,
    );
  }

  // --- Report: advisory contrast findings ---
  console.log('\n=== ADVISORY (non-blocking): WCAG contrast spot-check ===');
  if (advisoryFindings.length === 0) {
    console.log('No contrast pairs sampled.');
  } else {
    for (const f of advisoryFindings) {
      const flag = f.ratio < 4.5 ? '  ⚠ below 4.5:1' : '';
      console.log(
        `  ${f.theme.padEnd(5)}  ${f.selector.padEnd(10)}  ${f.ratio.toFixed(2)}:1  ` +
          `(text ${f.fg} on ${f.bg})${flag}`,
      );
    }
    const belowLight = advisoryFindings.filter((f) => f.theme === 'light' && f.ratio < 4.5).length;
    const belowDark = advisoryFindings.filter((f) => f.theme === 'dark' && f.ratio < 4.5).length;
    console.log(
      `  Summary: ${belowLight} light + ${belowDark} dark pairs below the ~AA 4.5:1 goal (advisory only).`,
    );
  }

  // --- Verdict ---
  console.log('');
  if (hardFailures > 0) {
    console.error(`FAILED: ${hardFailures} blocking check(s) failed.`);
    process.exitCode = 1;
  } else {
    console.log(
      'PASSED: no horizontal overflow and single-document-scroller confirmed on all views.',
    );
  }
}

main().catch((err) => {
  console.error('Harness crashed:', err);
  process.exitCode = 1;
});
