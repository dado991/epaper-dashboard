import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import type { CacheTransition, FsSample, ResourceSample, TraceEvent } from './types.js';

const execFileAsync = promisify(execFile);

const CACHE_POLL_MS = 1_500;
const RESOURCE_POLL_MS = 10_000;

interface CacheState {
  generatedAt: string;
  checkedAt: string | null;
  stale: number;
}

/** "123.4MiB" / "1.2GiB" / "512KiB" -> MiB. */
function parseMiB(s: string): number {
  const m = /([\d.]+)\s*([KMG]i?B|B)/i.exec(s);
  if (!m) return 0;
  const v = Number(m[1]);
  const unit = (m[2] ?? 'B').toLowerCase();
  if (unit.startsWith('g')) return v * 1024;
  if (unit.startsWith('m')) return v;
  if (unit.startsWith('k')) return v / 1024;
  return v / (1024 * 1024);
}

/**
 * Observes the running stack from the outside:
 * - `render_cache` transitions (read-only host access to the bind-mounted DB),
 *   which tell a full render (generated_at moved) from a skipped check
 *   (only checked_at moved),
 * - container CPU/memory via `docker stats`,
 * - SQLite file and WAL size.
 */
export class Sampler {
  readonly transitions: CacheTransition[] = [];
  readonly resources: ResourceSample[] = [];
  readonly fs: FsSample[] = [];
  private readonly db: Database.Database;
  private readonly prev = new Map<string, CacheState>();
  private timers: NodeJS.Timeout[] = [];
  private statsBusy = false;

  constructor(
    private readonly dbPath: string,
    private readonly containers: string[],
  ) {
    this.db = new Database(dbPath, { readonly: true });
    this.db.pragma('busy_timeout = 2000');
  }

  start(): void {
    this.pollCache();
    void this.pollResources();
    this.timers.push(setInterval(() => this.pollCache(), CACHE_POLL_MS));
    this.timers.push(setInterval(() => void this.pollResources(), RESOURCE_POLL_MS));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.pollCache();
  }

  /**
   * Final DB state for debugging: configuration tables and render_cache
   * metadata. Image blobs are replaced by their size, and any column that looks
   * like a credential (token, secret, password, api key) is dropped.
   */
  snapshotState(): Record<string, unknown> {
    const SENSITIVE = /token|secret|password|api_?key/i;
    const scrub = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
      rows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(row)) {
          if (SENSITIVE.test(k)) continue;
          out[k] = Buffer.isBuffer(v) ? `<blob ${v.length} bytes>` : v;
        }
        return out;
      });
    const state: Record<string, unknown> = {};
    for (const table of [
      'devices',
      'device_pages',
      'dashboards',
      'dashboard_widgets',
      'widgets',
      'layouts',
      'settings',
    ]) {
      try {
        state[table] = scrub(
          this.db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>,
        );
      } catch {
        state[table] = 'unavailable';
      }
    }
    try {
      state.render_cache = this.db
        .prepare(
          'SELECT dashboard_id, device_id, data_hash, fingerprint, generated_at, checked_at, dashboard_rev, length(image_data) AS image_bytes FROM render_cache',
        )
        .all();
    } catch {
      state.render_cache = 'unavailable';
    }
    return state;
  }

  /** Releases the DB handle. Call after the last `readEvents`. */
  close(): void {
    this.db.close();
  }

  /** Highest event id currently stored (used to ignore setup-time events). */
  maxEventId(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get() as {
      m: number;
    };
    return row.m;
  }

  /** Trace events recorded after `afterId`. */
  readEvents(afterId: number): TraceEvent[] {
    const rows = this.db
      .prepare(
        'SELECT id, event_type, created_at, description, device_id, dashboard_id, widget_id FROM events WHERE id > ? ORDER BY id',
      )
      .all(afterId) as Array<{
      id: number;
      event_type: string;
      created_at: string;
      description: string;
      device_id: number | null;
      dashboard_id: number | null;
      widget_id: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      type: r.event_type,
      t: parseDbTime(r.created_at),
      description: r.description,
      deviceId: r.device_id,
      dashboardId: r.dashboard_id,
      widgetId: r.widget_id,
    }));
  }

  private pollCache(): void {
    try {
      const rows = this.db
        .prepare(
          // Staleness is computed, not stored: a row is stale when its revision
          // stamp differs from the current dashboard revision.
          `SELECT rc.dashboard_id AS d, rc.device_id AS v, rc.generated_at AS g, rc.checked_at AS c,
             (rc.dashboard_rev != COALESCE(da.revision, -2)) AS s
           FROM render_cache rc
           LEFT JOIN dashboards da ON da.id = rc.dashboard_id`,
        )
        .all() as Array<{ d: number; v: number; g: string; c: string | null; s: number }>;
      const t = Date.now();
      for (const r of rows) {
        const key = `${r.d}:${r.v}`;
        const before = this.prev.get(key);
        const now: CacheState = { generatedAt: r.g, checkedAt: r.c, stale: r.s };
        this.prev.set(key, now);
        if (!before) {
          this.transitions.push({ t, dashboardId: r.d, deviceId: r.v, kind: 'first' });
        } else if (before.generatedAt !== now.generatedAt) {
          this.transitions.push({ t, dashboardId: r.d, deviceId: r.v, kind: 'full' });
        } else if (before.checkedAt !== now.checkedAt) {
          this.transitions.push({ t, dashboardId: r.d, deviceId: r.v, kind: 'check' });
        }
        if (before && before.stale === 0 && now.stale === 1) {
          this.transitions.push({ t, dashboardId: r.d, deviceId: r.v, kind: 'stale' });
        }
      }
    } catch {
      // Transient SQLITE_BUSY while the backend checkpoints; next poll recovers.
    }
  }

  private async pollResources(): Promise<void> {
    if (this.statsBusy) return;
    this.statsBusy = true;
    try {
      const t = Date.now();
      const { stdout } = await execFileAsync(
        'docker',
        ['stats', '--no-stream', '--format', '{{json .}}', ...this.containers],
        { timeout: 30_000 },
      );
      for (const line of stdout.split('\n').filter(Boolean)) {
        const j = JSON.parse(line) as { Name: string; CPUPerc: string; MemUsage: string };
        this.resources.push({
          t,
          container: j.Name,
          cpuPct: Number.parseFloat(j.CPUPerc) || 0,
          memMiB: parseMiB(j.MemUsage.split('/')[0] ?? ''),
        });
      }
      let dbBytes = 0;
      let walBytes = 0;
      try {
        dbBytes = statSync(this.dbPath).size;
      } catch {
        /* not there yet */
      }
      try {
        walBytes = statSync(`${this.dbPath}-wal`).size;
      } catch {
        /* no WAL right now */
      }
      this.fs.push({ t, dbBytes, walBytes });
    } catch {
      // docker stats can time out under load; skip this sample.
    } finally {
      this.statsBusy = false;
    }
  }
}

/** Events store ISO strings; tolerate SQLite's `YYYY-MM-DD HH:MM:SS` (UTC) too. */
export function parseDbTime(s: string): number {
  const iso = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s) ? `${s.replace(' ', 'T')}Z` : s;
  return new Date(iso).getTime();
}
