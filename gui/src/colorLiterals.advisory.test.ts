import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Advisory source-scan for remaining static color literals (Task 15.1,
 * design §1 "Migration" + §10 source-scan, §3 preview isolation).
 *
 * This test walks every `.vue` file under `gui/src` and REPORTS (via
 * console.warn / console.info) remaining static hex color literals in
 * `<style>`/`<template>` blocks and inline `style="…"` color declarations, so
 * migration gaps to design tokens surface as a quality signal.
 *
 * It is ADVISORY / NON-BLOCKING per design §1: it MUST NOT hard-fail the
 * suite on findings. The only hard assertions here are trivial self-checks of
 * the scanner itself (it scanned >0 files; the exemption filter works on a
 * known sample) — mirroring the pattern in `paletteContrast.advisory.test.ts`.
 *
 * Permitted dynamic/data-driven color exceptions (design §1 last para, §3) are
 * exempted so the advisory output reports only *unexpected* leftover statics:
 *   - `App.vue` token DEFINITION blocks (`:root`, `[data-theme]`,
 *     `[data-palette]`) — these declare the tokens themselves (design §1/§2),
 *     they are the source of truth, not leftovers.
 *   - Dashboard background-color / border-color pickers that store hex values
 *     like `#ffffff` / `#000000` (dynamic user-data colors) in
 *     DashboardCreate / DashboardEdit.
 *   - ScheduleTimeline dynamic HSL / `:style` bindings and legend swatch
 *     colors (data-driven), plus the on-block `#fff` label text that sits on
 *     those data-driven colored blocks.
 *   - Fixed monochrome PREVIEW / output surfaces (design §3 preview isolation):
 *     `.preview-*` / `.card-preview` backgrounds `#f5f5f5` / `#fafafa`,
 *     placeholder `#999`, preview label `#1a1a1a`.
 *   - The AppLayout backdrop `rgba(0,0,0,0.3)` scrim.
 *
 * Best-effort: Requirements 1.3, 1.4.
 */

// ---------------------------------------------------------------------------
// Locate the gui/src directory relative to this test file.
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = HERE; // this file lives at gui/src/

/** Recursively collect every `.vue` file path under `root`. */
function collectVueFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (entry.endsWith('.vue')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

// ---------------------------------------------------------------------------
// Scanner: find static hex literals and inline style color declarations.
// ---------------------------------------------------------------------------

/**
 * A hex color literal: #rgb, #rrggbb, #rgba, #rrggbbaa. The leading
 * `(?<!&)` negative lookbehind avoids matching numeric HTML entities such as
 * `&#9776;` (the hamburger glyph), which are not colors.
 */
const HEX_LITERAL = /(?<!&)#[0-9a-fA-F]{3,8}\b/g;

/** An inline `style="…"` (or `:style="…string…"`) attribute value. */
const INLINE_STYLE_ATTR = /\bstyle\s*=\s*"([^"]*)"/g;

/** Color-related CSS declaration inside an inline style string. */
const INLINE_COLOR_DECL = /(?:^|;)\s*(?:color|background(?:-color)?|border(?:-[a-z]+)?-color)\s*:/i;

export interface Finding {
  /** Repo-relative path of the .vue file. */
  file: string;
  /** 1-based line number of the match. */
  line: number;
  /** The matched snippet (trimmed line). */
  snippet: string;
  /** Why it matched: a static hex literal or an inline color declaration. */
  kind: 'hex-literal' | 'inline-color';
}

/**
 * Scan a single .vue file's raw text for candidate static color literals.
 * Returns raw (un-exempted) findings; exemptions are applied by `isExempt`.
 */
export function scanSource(relPath: string, text: string): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split('\n');

  lines.forEach((rawLine, i) => {
    const lineNo = i + 1;
    const trimmed = rawLine.trim();

    // (a) static hex literals anywhere in template/style/inline.
    if (HEX_LITERAL.test(rawLine)) {
      HEX_LITERAL.lastIndex = 0;
      findings.push({ file: relPath, line: lineNo, snippet: trimmed, kind: 'hex-literal' });
    }
    HEX_LITERAL.lastIndex = 0;

    // (b) inline style="…" attributes carrying a color declaration.
    let m: RegExpExecArray | null;
    while ((m = INLINE_STYLE_ATTR.exec(rawLine)) !== null) {
      const styleBody = m[1] ?? '';
      if (INLINE_COLOR_DECL.test(styleBody)) {
        findings.push({ file: relPath, line: lineNo, snippet: trimmed, kind: 'inline-color' });
      }
    }
    INLINE_STYLE_ATTR.lastIndex = 0;
  });

  return findings;
}

// ---------------------------------------------------------------------------
// Exemptions: permitted dynamic/data-driven/isolated color exceptions.
//
// Each entry documents WHY it is allowed so the advisory output only reports
// genuinely-unexpected leftover statics. A finding is exempt when its file
// matches `file` (substring) AND its snippet matches `pattern`.
// ---------------------------------------------------------------------------

interface Exemption {
  /** Substring match against the repo-relative file path. */
  file: string;
  /** Regex the finding snippet must match to be exempt. */
  pattern: RegExp;
  /** Human-readable justification (kept in output for auditability). */
  reason: string;
}

const EXEMPTIONS: Exemption[] = [
  // --- App.vue token DEFINITION blocks (design §1/§2): the tokens themselves.
  // The whole `:root`/`[data-theme]`/`[data-palette]` primitive+semantic
  // declaration region is the source of truth, not a migration leftover.
  {
    file: 'App.vue',
    pattern: /--[a-z0-9-]+\s*:\s*#[0-9a-fA-F]{3,8}/i,
    reason: 'App.vue design-token definition (§1/§2 Tier-1/Tier-2 custom property)',
  },

  // --- Dashboard color pickers (dynamic user-data colors, §1 last para).
  {
    file: 'views/DashboardCreate.vue',
    pattern: /#(?:ffffff|000000)/i,
    reason: 'dashboard border/background color picker default (dynamic user data)',
  },
  {
    file: 'views/DashboardEdit.vue',
    pattern: /#(?:ffffff|000000)/i,
    reason: 'dashboard border/background color picker default (dynamic user data)',
  },

  // --- Preview / output surfaces: fixed monochrome, isolated from theme (§3).
  {
    file: '.vue',
    pattern: /#(?:f5f5f5|fafafa|999|1a1a1a)\b/i,
    reason: 'fixed monochrome preview/output surface (design §3 preview isolation)',
  },

  // --- ScheduleTimeline: data-driven block/legend colors + on-block label text.
  {
    file: 'components/ScheduleTimeline.vue',
    pattern: /#fff\b/i,
    reason: 'label text on data-driven colored schedule blocks (data-driven surface)',
  },

  // --- EventLog: dark, isolated terminal/console output surface (intentionally
  // not themed — mirrors a fixed dark code console).
  {
    file: 'components/EventLog.vue',
    pattern: /#(?:1e1e1e|d4d4d4|808080|6a6a6a)\b/i,
    reason: 'isolated dark terminal/console output surface (not theme-driven)',
  },

  // --- TypographyControls: the `.typo-preview` is a fixed monochrome preview
  // surface (design §3, explicitly documented in-file), and the widget text
  // color picker default/placeholder is dynamic user data.
  {
    file: 'components/TypographyControls.vue',
    pattern: /#(?:ccc|d9d9d9|000|000000|ffffff)\b/i,
    reason: 'typo-preview monochrome surface (§3) + dynamic text-color picker default/placeholder',
  },

  // --- Widget forms: text/overlay color picker defaults are dynamic user data
  // (same category as the dashboard color pickers, §1 last para).
  {
    file: 'components/widgets/',
    pattern: /(?:textColor|overlayBackgroundColor|Color)\b.*#(?:000000|ffffff)\b/i,
    reason: 'widget color-picker default (dynamic user data)',
  },
];

/** True when a finding matches a documented, permitted exemption. */
export function isExempt(f: Finding): boolean {
  return EXEMPTIONS.some((ex) => f.file.includes(ex.file) && ex.pattern.test(f.snippet));
}

// ---------------------------------------------------------------------------
// Scanner self-checks (the ONLY hard assertions — validate the scanner, not
// the migration state).
// ---------------------------------------------------------------------------

describe('color-literal scanner self-checks', () => {
  it('scans more than zero .vue files under gui/src', () => {
    const files = collectVueFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(0);
  });

  it('detects a static hex literal in style/template text', () => {
    const found = scanSource('sample.vue', '.btn { background: #333; }');
    expect(found.some((f) => f.kind === 'hex-literal')).toBe(true);
  });

  it('detects an inline style="" color declaration', () => {
    const found = scanSource('sample.vue', '<div style="color: #abc; width: 10px" />');
    expect(found.some((f) => f.kind === 'inline-color')).toBe(true);
  });

  it('does NOT flag a dynamic :style geometry binding as an inline color', () => {
    const found = scanSource('sample.vue', '<span :style="{ left, width }" />');
    expect(found.some((f) => f.kind === 'inline-color')).toBe(false);
  });

  it('exempts a known preview surface hex sample', () => {
    const sample: Finding = {
      file: 'gui/src/views/WidgetList.vue',
      line: 1,
      snippet: 'background: #f5f5f5;',
      kind: 'hex-literal',
    };
    expect(isExempt(sample)).toBe(true);
  });

  it('exempts a known dashboard color-picker default', () => {
    const sample: Finding = {
      file: 'gui/src/views/DashboardCreate.vue',
      line: 1,
      snippet: "boxBackground.value = value ? 'transparent' : '#ffffff';",
      kind: 'hex-literal',
    };
    expect(isExempt(sample)).toBe(true);
  });

  it('does NOT match a numeric HTML entity like &#9776; as a hex color', () => {
    const found = scanSource('sample.vue', '<span class="hamburger">&#9776;</span>');
    expect(found.some((f) => f.kind === 'hex-literal')).toBe(false);
  });

  it('exempts the isolated EventLog terminal surface', () => {
    const sample: Finding = {
      file: 'gui/src/components/EventLog.vue',
      line: 1,
      snippet: 'background: #1e1e1e;',
      kind: 'hex-literal',
    };
    expect(isExempt(sample)).toBe(true);
  });

  it('exempts a widget color-picker default', () => {
    const sample: Finding = {
      file: 'gui/src/components/widgets/StaticTextForm.vue',
      line: 1,
      snippet: "textColor: (props.initialConfig.textColor as string) || '#000000',",
      kind: 'hex-literal',
    };
    expect(isExempt(sample)).toBe(true);
  });

  it('does NOT exempt an arbitrary leftover static color', () => {
    const sample: Finding = {
      file: 'gui/src/views/SomeView.vue',
      line: 1,
      snippet: 'color: #c0392b;',
      kind: 'hex-literal',
    };
    expect(isExempt(sample)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Advisory scan: report (never fail) remaining static color literals.
// ---------------------------------------------------------------------------

describe('advisory static color-literal scan — reported, non-blocking', () => {
  it('reports remaining un-exempted static color literals in gui/src/**/*.vue', () => {
    const files = collectVueFiles(SRC_ROOT);

    const all: Finding[] = [];
    for (const abs of files) {
      const rel = relative(join(SRC_ROOT, '..', '..'), abs); // repo-relative-ish
      const text = readFileSync(abs, 'utf8');
      all.push(...scanSource(rel, text));
    }

    const exempt = all.filter(isExempt);
    const leftover = all.filter((f) => !isExempt(f));

    // Group leftover findings by file for readable output.
    const byFile = new Map<string, Finding[]>();
    for (const f of leftover) {
      const arr = byFile.get(f.file) ?? [];
      arr.push(f);
      byFile.set(f.file, arr);
    }

    if (leftover.length > 0) {
      const lines: string[] = [];
      for (const [file, group] of Array.from(byFile.entries()).sort()) {
        lines.push(`  ${file}`);
        for (const f of group) {
          lines.push(`    L${f.line} [${f.kind}] ${f.snippet}`);
        }
      }
      console.warn(
        `\n[advisory] ${leftover.length} remaining un-exempted static color ` +
          `literal(s) across ${byFile.size} file(s) (non-blocking — migrate to ` +
          `design tokens where not genuinely dynamic):\n` +
          lines.join('\n') +
          `\n\n(${exempt.length} finding(s) matched documented dynamic/preview/` +
          `token exemptions and were not reported.)\n`,
      );
    } else {
      console.info(
        `[advisory] no un-exempted static color literals found in gui/src/**/*.vue ` +
          `(${exempt.length} finding(s) matched documented exemptions).`,
      );
    }

    // ADVISORY: this scan never hard-fails the suite. The self-check block
    // above holds the only hard assertions.
    expect(true).toBe(true);
  });
});
