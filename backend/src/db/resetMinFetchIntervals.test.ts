import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from './client.js';
import { migrationsFolder } from './migrate.js';
import { resetMinFetchIntervals } from './seed.js';

/**
 * `resetMinFetchIntervals` tests (Render & Refresh Consistency task 2.2).
 *
 * The step runs against the fully-migrated schema (the renamed
 * `min_fetch_interval_seconds` column plus `last_success_at` are both present),
 * so these replay EVERY generated migration — including the layout_template
 * drop — before exercising the data step directly, mirroring the production
 * runner ordering (migrate → seed/backfill → reset).
 *
 * Covered:
 *   - runs once / is a no-op on re-run (Req 3.5, idempotent-by-marker);
 *   - correct `min_fetch_interval_seconds` per provider policy (900 remote,
 *     0 static/computed; url-mode static_image counts as remote);
 *   - `last_success_at` backfilled from `last_fetched_at` only where
 *     `last_fetch_status = 'ok'`.
 */

interface WidgetRow {
  id: number;
  min_fetch_interval_seconds: number;
  last_success_at: string | null;
}

/** Replays every generated migration SQL file in chronological order. */
function applyAllMigrations(sqlite: Database.Database): void {
  const files = readdirSync(migrationsFolder)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    const raw = readFileSync(path.join(migrationsFolder, file), 'utf8');
    for (const stmt of raw.split('--> statement-breakpoint')) {
      const trimmed = stmt.trim();
      if (trimmed.length > 0) {
        sqlite.exec(trimmed);
      }
    }
  }
}

describe('resetMinFetchIntervals', () => {
  let dir: string;
  let sqlite: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-dashboard-reset-'));
    sqlite = createDb(path.join(dir, 'test.sqlite')).sqlite;
    applyAllMigrations(sqlite);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function insertWidget(
    id: number,
    type: string,
    config: unknown,
    opts: { minInterval?: number; lastFetchedAt?: string | null; lastFetchStatus?: string | null } = {},
  ): void {
    sqlite
      .prepare(
        `INSERT INTO widgets
           (id, name, type, config, min_fetch_interval_seconds, last_fetched_at, last_fetch_status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        `widget-${id}`,
        type,
        JSON.stringify(config),
        opts.minInterval ?? 900,
        opts.lastFetchedAt ?? null,
        opts.lastFetchStatus ?? null,
      );
  }

  function widget(id: number): WidgetRow {
    return sqlite
      .prepare(
        `SELECT id, min_fetch_interval_seconds, last_success_at FROM widgets WHERE id = ?`,
      )
      .get(id) as WidgetRow;
  }

  function markerCount(): number {
    const row = sqlite
      .prepare(`SELECT COUNT(*) AS c FROM app_config WHERE key = 'min_fetch_interval_reset_v1'`)
      .get() as { c: number };
    return row.c;
  }

  it('sets 900 for remote widgets and 0 for static/computed widgets', () => {
    // static: static_text + upload-mode static_image
    insertWidget(1, 'static_text', { text: 'hi' }, { minInterval: 42 });
    insertWidget(2, 'static_image', { imageSourceMode: 'upload', src: 'x.png' }, { minInterval: 42 });
    // computed: datetime / countdown / world_clocks
    insertWidget(3, 'datetime', {}, { minInterval: 42 });
    insertWidget(4, 'countdown', { target: '2030-01-01' }, { minInterval: 42 });
    insertWidget(5, 'world_clocks', { zones: [] }, { minInterval: 42 });
    // remote: network providers + url-mode static_image
    insertWidget(6, 'google_calendar', { icsUrl: 'https://x/y.ics' }, { minInterval: 42 });
    insertWidget(7, 'weather', { city: 'Oslo' }, { minInterval: 42 });
    insertWidget(8, 'static_image', { imageSourceMode: 'url', sourceUrl: 'https://x/y.png' }, { minInterval: 42 });

    resetMinFetchIntervals(sqlite);

    // static + computed → 0
    for (const id of [1, 2, 3, 4, 5]) {
      expect(widget(id).min_fetch_interval_seconds, `widget ${id}`).toBe(0);
    }
    // remote → 900
    for (const id of [6, 7, 8]) {
      expect(widget(id).min_fetch_interval_seconds, `widget ${id}`).toBe(900);
    }
  });

  it("backfills last_success_at from last_fetched_at only where last_fetch_status is 'ok'", () => {
    insertWidget(1, 'weather', { city: 'Oslo' }, {
      lastFetchedAt: '2025-01-01T00:00:00.000Z',
      lastFetchStatus: 'ok',
    });
    insertWidget(2, 'weather', { city: 'Oslo' }, {
      lastFetchedAt: '2025-01-02T00:00:00.000Z',
      lastFetchStatus: 'error',
    });
    insertWidget(3, 'weather', { city: 'Oslo' }, {
      lastFetchedAt: null,
      lastFetchStatus: null,
    });

    resetMinFetchIntervals(sqlite);

    expect(widget(1).last_success_at).toBe('2025-01-01T00:00:00.000Z');
    expect(widget(2).last_success_at).toBeNull();
    expect(widget(3).last_success_at).toBeNull();
  });

  it('runs exactly once: a re-run is a no-op and does not touch widget rows', () => {
    insertWidget(1, 'weather', { city: 'Oslo' }, { minInterval: 42, lastFetchedAt: '2025-01-01T00:00:00.000Z', lastFetchStatus: 'ok' });

    resetMinFetchIntervals(sqlite);
    expect(markerCount()).toBe(1);
    expect(widget(1).min_fetch_interval_seconds).toBe(900);

    // Simulate a later manual change that a second run must NOT overwrite.
    sqlite.prepare('UPDATE widgets SET min_fetch_interval_seconds = 123 WHERE id = 1').run();

    resetMinFetchIntervals(sqlite);

    // Still a single marker, and the second run left the row untouched.
    expect(markerCount()).toBe(1);
    expect(widget(1).min_fetch_interval_seconds).toBe(123);
  });

  it('treats a widget with malformed config as remote (safe default)', () => {
    sqlite
      .prepare(
        `INSERT INTO widgets (id, name, type, config, min_fetch_interval_seconds)
         VALUES (1, 'bad', 'static_image', '{not json', 42)`,
      )
      .run();

    resetMinFetchIntervals(sqlite);

    // url-vs-upload is undecidable without a parseable config, so it falls back
    // to the remote baseline rather than being treated as static.
    expect(widget(1).min_fetch_interval_seconds).toBe(900);
  });
});
