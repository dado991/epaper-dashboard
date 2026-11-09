import { DASHBOARD_SPECS, RENDER_TIMEOUT_MS } from './config.js';
import type { Scenario } from './scenario.js';
import type {
  Assertion,
  CacheTransition,
  DeviceRuntime,
  FsSample,
  RequestRecord,
  ResourceSample,
  TimelineMark,
  TraceEvent,
} from './types.js';

export interface RunData {
  startedAt: number;
  endedAt: number;
  schedulerIntervalMs: number;
  /** p95 latency budget for responses served from cache. */
  cacheP95BudgetMs: number;
  scenario: Scenario;
  records: RequestRecord[];
  transitions: CacheTransition[];
  resources: ResourceSample[];
  fs: FsSample[];
  events: TraceEvent[];
  marks: TimelineMark[];
  burst?: { deviceKey: string; start: number; end: number; n: number };
  /** Final DB state snapshot (secrets removed), written to state.json. */
  state?: Record<string, unknown>;
}

export interface LatencyStats {
  n: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface DeviceStats {
  key: string;
  mode: string;
  requests: number;
  s200: number;
  s304: number;
  errors: number;
  bySource: Record<string, number>;
  /** Latency of the first successful response (the cold start), ms. */
  firstImageMs: number;
  latencyAll: LatencyStats;
  latencyCache: LatencyStats;
  latencyRender: LatencyStats;
  renderEvents: number;
  renderErrors: number;
  renderMs: LatencyStats;
  renderMsTotal: number;
  fullRenders: number;
  skippedChecks: number;
}

export interface LoadStats {
  renderEventsTotal: number;
  byMode: Record<string, { events: number; msTotal: number; full: number; checks: number }>;
  durationMs: LatencyStats;
  /** Fraction of the run with at least one render call in flight. */
  busyFraction: number;
  maxConcurrent: number;
  /** Fraction of the run with two or more render calls in flight (queued behind each other). */
  contendedFraction: number;
}

export interface ResourceSummary {
  container: string;
  cpuAvg: number;
  cpuP95: number;
  cpuMax: number;
  memFirst: number;
  memAvg: number;
  memMax: number;
  memLast: number;
  cpuSeries: number[];
  memSeries: number[];
}

export interface PropagationRow {
  device: string;
  mode: string;
  mark: string;
  /** Seconds from the edit until the device was served a new image (null if never within the run). */
  secondsToFreshImage: number | null;
}

export interface RemoteStats {
  widget: string;
  ok: number;
  errors: number;
  sampleError?: string;
}

export interface Analysis {
  assertions: Assertion[];
  devices: DeviceStats[];
  load: LoadStats;
  resources: ResourceSummary[];
  db: { startBytes: number; endBytes: number; walMaxBytes: number };
  propagation: PropagationRow[];
  remote: RemoteStats[];
  /** Render events per minute per device (index = minute since start). */
  heatmap: Record<string, number[]>;
}

const RENDER_SOURCES = new Set(['rendered', 'render-skipped', 'cache-fallback']);
const isPoll = (r: RequestRecord): boolean => r.kind === 'poll' || r.kind === 'burst';

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx] ?? Number.NaN;
}

function latency(values: number[]): LatencyStats {
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: values.length ? Math.max(...values) : Number.NaN,
  };
}

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : Number.NaN;
}

/** "...: dashboard id 1 (X) -> device id 2 (Y) (1234 ms)" -> 1234. */
function renderDurationMs(description: string): number | null {
  const m = /\((\d+) ms\)/.exec(description);
  return m ? Number(m[1]) : null;
}

/** Downsamples a series to at most `n` points by bucket averaging. */
function downsample(values: number[], n: number): number[] {
  if (values.length <= n) return values;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i * values.length) / n);
    const to = Math.floor(((i + 1) * values.length) / n);
    out.push(mean(values.slice(from, Math.max(to, from + 1))));
  }
  return out;
}

interface RenderEvent extends TraceEvent {
  durMs: number;
  ok: boolean;
}

export function analyze(run: RunData): Analysis {
  const { scenario } = run;
  const devices = scenario.devices;
  const byKey = new Map<string, DeviceRuntime>(devices.map((d) => [d.key, d]));
  const tick = run.schedulerIntervalMs;
  const totalMs = Math.max(1, run.endedAt - run.startedAt);
  const assertions: Assertion[] = [];
  const add = (id: string, title: string, status: Assertion['status'], detail: string): void => {
    assertions.push({ id, title, status, detail });
  };

  // ── Events ─────────────────────────────────────────────────────────────
  const renderEvents: RenderEvent[] = run.events
    .filter(
      (e) =>
        (e.type === 'dashboard-render-success' || e.type === 'dashboard-render-error') &&
        e.deviceId !== null,
    )
    .map((e) => ({
      ...e,
      durMs: renderDurationMs(e.description) ?? 0,
      ok: e.type === 'dashboard-render-success',
    }));
  const maxDur = renderEvents.length ? Math.max(...renderEvents.map((e) => e.durMs)) : 0;
  const eventsOf = (d: DeviceRuntime): RenderEvent[] =>
    renderEvents.filter((e) => e.deviceId === d.id);
  const staleMarksFor = (d: DeviceRuntime): TimelineMark[] =>
    run.marks.filter((m) => m.dashboardId === d.dashboardId && m.what.startsWith('edit'));
  const polled = (d: DeviceRuntime): RequestRecord[] =>
    run.records.filter((r) => r.deviceKey === d.key && isPoll(r)).sort((a, b) => a.t - b.t);
  const transitionsOf = (d: DeviceRuntime): CacheTransition[] =>
    run.transitions.filter((t) => t.deviceId === d.id && t.dashboardId === d.dashboardId);

  // ── Per-device stats ───────────────────────────────────────────────────
  const deviceStats: DeviceStats[] = devices.map((d) => {
    const recs = polled(d);
    const bySource: Record<string, number> = {};
    for (const r of recs) {
      const k = r.status === 0 ? 'network-error' : (r.source ?? 'none');
      bySource[k] = (bySource[k] ?? 0) + 1;
    }
    const ev = eventsOf(d);
    const tr = transitionsOf(d);
    return {
      key: d.key,
      mode: d.mode,
      requests: recs.length,
      s200: recs.filter((r) => r.status === 200).length,
      s304: recs.filter((r) => r.status === 304).length,
      errors: recs.filter((r) => r.status !== 200 && r.status !== 304).length,
      firstImageMs: recs.find((r) => r.status === 200)?.latencyMs ?? Number.NaN,
      bySource,
      latencyAll: latency(recs.map((r) => r.latencyMs)),
      latencyCache: latency(recs.filter((r) => r.source === 'cache').map((r) => r.latencyMs)),
      latencyRender: latency(
        recs
          .filter((r) => r.source !== null && RENDER_SOURCES.has(r.source))
          .map((r) => r.latencyMs),
      ),
      renderEvents: ev.length,
      renderErrors: ev.filter((e) => !e.ok).length,
      renderMs: latency(ev.map((e) => e.durMs)),
      renderMsTotal: ev.reduce((a, e) => a + e.durMs, 0),
      fullRenders: tr.filter((t) => t.kind === 'full' || t.kind === 'first').length,
      skippedChecks: tr.filter((t) => t.kind === 'check').length,
    };
  });

  // ── Lazy assertions ────────────────────────────────────────────────────
  for (const d of devices.filter((x) => x.mode === 'lazy')) {
    const recs = polled(d);
    const attempts = recs.filter((r) => r.source !== null && RENDER_SOURCES.has(r.source));

    // L-attrib: every render of a lazy device must be caused by one of its own requests.
    const TOL = 3_000;
    const unmatched = eventsOf(d).filter(
      (e) => !attempts.some((r) => r.t - TOL <= e.t && e.t <= r.t + r.latencyMs + TOL),
    );
    add(
      `${d.key}-attrib`,
      `${d.key} (lazy): scheduler never renders it`,
      unmatched.length === 0 ? 'pass' : 'fail',
      `${eventsOf(d).length} render events, ${unmatched.length} not explained by a request of this device`,
    );

    // L-floor: render checks are at least the floor apart (unless an edit made the cache stale).
    const checks: RequestRecord[] = [];
    for (const r of attempts.filter((x) => x.source !== 'cache-fallback')) {
      const prev = checks[checks.length - 1];
      // Requests of one burst share a single render check.
      if (prev && r.t < prev.t + prev.latencyMs + TOL) continue;
      checks.push(r);
    }
    const marks = staleMarksFor(d);
    let violations = 0;
    let pairs = 0;
    let minGap = Number.POSITIVE_INFINITY;
    for (let i = 1; i < checks.length; i++) {
      const a = checks[i - 1]!;
      const b = checks[i]!;
      const aEnd = a.t + a.latencyMs;
      const bEnd = b.t + b.latencyMs;
      if (marks.some((m) => m.t > aEnd && m.t <= bEnd)) continue;
      pairs++;
      const gap = bEnd - aEnd;
      minGap = Math.min(minGap, gap);
      if (gap < d.floorSeconds * 1000 - 1_500) violations++;
    }
    add(
      `${d.key}-floor`,
      `${d.key} (lazy): render checks respect the ${d.floorSeconds}s floor`,
      pairs === 0 ? 'skip' : violations === 0 ? 'pass' : 'fail',
      pairs === 0
        ? 'fewer than two render checks observed'
        : `${pairs} consecutive pairs, ${violations} closer than the floor, shortest gap ${(minGap / 1000).toFixed(1)}s`,
    );

    // L-stale: the first request after an edit renders, even inside the floor.
    for (const m of marks) {
      const first = recs.find((r) => r.t >= m.t);
      if (!first) continue;
      add(
        `${d.key}-stale-${m.t}`,
        `${d.key} (lazy): first request after "${m.what}" renders a new image`,
        first.source === 'rendered' ? 'pass' : 'fail',
        `X-Render-Source=${first.source ?? 'none'} (HTTP ${first.status}) ${((first.t - m.t) / 1000).toFixed(1)}s after the edit`,
      );
    }
  }

  // ── Scheduled assertions ───────────────────────────────────────────────
  for (const d of devices.filter((x) => x.mode === 'scheduled')) {
    const recs = polled(d);
    const nonCache = recs.filter((r) => r.source !== null && RENDER_SOURCES.has(r.source));
    const firstOk = recs.find((r) => r.status === 200);
    const coldOnly = nonCache.length === 0 || (nonCache.length === 1 && nonCache[0] === firstOk);
    add(
      `${d.key}-endpoint`,
      `${d.key} (scheduled): /image serves the cache, rendering only on the cold start`,
      coldOnly ? 'pass' : 'fail',
      `${nonCache.length} responses triggered a render check (${nonCache.length === 1 ? 'the first request' : 'allowed: first request only'})`,
    );

    // S-cadence: gaps between scheduler render checks follow max(dashboard interval, floor).
    const cadenceS = Math.max(DASHBOARD_SPECS[d.dashboardKey].refreshSeconds, d.floorSeconds);
    const ev = eventsOf(d).sort((a, b) => a.t - b.t);
    const marks = staleMarksFor(d);
    const lower = cadenceS * 1000 - maxDur - 1_500;
    const upper = cadenceS * 1000 + tick + 3 * maxDur + 5_000;

    // S-cold: the cold start (first image) must cost exactly one render. The
    // endpoint renders on the cache miss; the scheduler must then see a fresh
    // row and leave it alone until the cadence elapses.
    const first = ev[0];
    const second = ev[1];
    const coldPair =
      first !== undefined &&
      second !== undefined &&
      first.t - run.startedAt < 30_000 &&
      !marks.some((m) => m.t > first.t && m.t <= second.t);
    add(
      `${d.key}-cold`,
      `${d.key} (scheduled): the cold start costs one render, not two`,
      !coldPair ? 'pass' : second.t - first.t >= lower ? 'pass' : 'fail',
      !coldPair
        ? `${ev.length} render events in total, no early repeat`
        : `second render ${((second.t - first.t) / 1000).toFixed(1)}s after the first (cadence ${cadenceS}s)`,
    );

    let pairs = 0;
    let bad = 0;
    const gaps: number[] = [];
    for (let i = 1; i < ev.length; i++) {
      const a = ev[i - 1]!;
      const b = ev[i]!;
      if (marks.some((m) => m.t > a.t && m.t <= b.t)) continue;
      // Already judged by the cold-start check above.
      if (i === 1 && coldPair) continue;
      pairs++;
      const gap = b.t - a.t;
      gaps.push(gap);
      if (gap < lower || gap > upper) bad++;
    }
    add(
      `${d.key}-cadence`,
      `${d.key} (scheduled): render checks every ~${cadenceS}s (max of dashboard interval and floor)`,
      pairs === 0 ? 'skip' : bad === 0 ? 'pass' : 'fail',
      pairs === 0
        ? `run too short to observe two checks (needs more than ${cadenceS}s)`
        : `${pairs} gaps, ${bad} outside [${(lower / 1000).toFixed(0)}s, ${(upper / 1000).toFixed(0)}s]; observed min ${(Math.min(...gaps) / 1000).toFixed(1)}s, median ${(percentile(gaps, 50) / 1000).toFixed(1)}s, max ${(Math.max(...gaps) / 1000).toFixed(1)}s`,
    );

    // S-stale: an edit makes the scheduler re-render within a couple of ticks.
    const tr = transitionsOf(d);
    for (const m of marks) {
      const full = tr.find((t) => t.kind === 'full' && t.t >= m.t);
      const allowed = 2 * tick + 3 * maxDur + 10_000;
      const delta = full ? full.t - m.t : null;
      add(
        `${d.key}-stale-${m.t}`,
        `${d.key} (scheduled): scheduler re-renders after "${m.what}"`,
        delta !== null && delta <= allowed ? 'pass' : 'fail',
        delta === null
          ? 'no new render observed before the end of the run'
          : `new image ${(delta / 1000).toFixed(1)}s after the edit (limit ${(allowed / 1000).toFixed(0)}s)`,
      );
    }
  }

  // ── Skip path: an unchanged dashboard should only be re-checked ─────────
  // A render check whose fingerprint matches the cached one skips the
  // screenshot. If many checks happened and none was skipped, the dashboard
  // data changes on every check (for example a widget stamping a timestamp).
  for (const s of deviceStats) {
    const checks = s.renderEvents;
    if (checks < 4) continue;
    add(
      `${s.key}-skip-path`,
      `${s.key}: unchanged re-checks skip the screenshot`,
      s.skippedChecks > 0 ? 'pass' : 'warn',
      `${checks} render checks, ${s.fullRenders} full renders, ${s.skippedChecks} skipped`,
    );
  }

  // ── Global assertions ──────────────────────────────────────────────────
  const polls = run.records.filter(isPoll);
  const renderErrors = renderEvents.filter((e) => !e.ok);
  add(
    'no-render-errors',
    'No dashboard render failed',
    renderErrors.length === 0 ? 'pass' : 'fail',
    renderErrors.length === 0
      ? `${renderEvents.length} render events, 0 errors`
      : `${renderErrors.length} errors, first: ${renderErrors[0]!.description.slice(0, 160)}`,
  );

  const badHttp = polls.filter((r) => r.status !== 200 && r.status !== 304);
  add(
    'no-http-errors',
    'Every device request got 200 or 304',
    badHttp.length === 0 ? 'pass' : 'fail',
    badHttp.length === 0
      ? `${polls.length} requests, all OK`
      : `${badHttp.length} bad of ${polls.length}, first: HTTP ${badHttp[0]!.status} ${badHttp[0]!.error ?? ''}`,
  );

  const badTok = run.records.filter((r) => r.kind === 'probe-bad-token');
  const badPage = run.records.filter((r) => r.kind === 'probe-bad-page');
  add(
    'probe-401',
    'Unknown device token always gets 401',
    badTok.length === 0 ? 'skip' : badTok.every((r) => r.status === 401) ? 'pass' : 'fail',
    `${badTok.length} probes`,
  );
  add(
    'probe-404',
    'Out-of-range page always gets 404',
    badPage.length === 0 ? 'skip' : badPage.every((r) => r.status === 404) ? 'pass' : 'fail',
    `${badPage.length} probes`,
  );

  const orphanId = scenario.dashboards.DO;
  const orphanEvents = run.events.filter(
    (e) => e.dashboardId === orphanId && e.type.startsWith('dashboard-render'),
  );
  add(
    'orphan-never-rendered',
    'A dashboard no device shows is never rendered',
    orphanEvents.length === 0 ? 'pass' : 'fail',
    `${orphanEvents.length} render events for the orphan dashboard`,
  );

  const allowedPairs = new Set(devices.map((d) => `${d.dashboardId}:${d.id}`));
  const strange = renderEvents.filter((e) => !allowedPairs.has(`${e.dashboardId}:${e.deviceId}`));
  add(
    'only-assigned-targets',
    'Only assigned (dashboard, device) pairs are rendered',
    strange.length === 0 ? 'pass' : 'fail',
    `${strange.length} render events for unassigned pairs`,
  );

  if (run.burst) {
    const dev = byKey.get(run.burst.deviceKey);
    const burstRecs = run.records.filter((r) => r.kind === 'burst');
    const inWindow = dev
      ? renderEvents.filter(
          (e) => e.deviceId === dev.id && e.t >= run.burst!.start && e.t <= run.burst!.end + 3_000,
        )
      : [];
    const allOk = burstRecs.every((r) => r.status === 200);
    add(
      'coalescing',
      `${run.burst.n} simultaneous requests share one render (${run.burst.deviceKey})`,
      allOk && inWindow.length === 1 ? 'pass' : 'fail',
      `${burstRecs.length} burst responses (${burstRecs.filter((r) => r.status === 200).length} OK), ${inWindow.length} render events in the window`,
    );
  } else {
    add('coalescing', 'Simultaneous requests share one render', 'skip', 'burst not run');
  }

  const cacheLat = polls.filter((r) => r.source === 'cache').map((r) => r.latencyMs);
  const p95c = percentile(cacheLat, 95);
  add(
    'cache-latency',
    `Cache-served responses stay fast (p95 under ${run.cacheP95BudgetMs} ms)`,
    cacheLat.length === 0 ? 'skip' : p95c <= run.cacheP95BudgetMs ? 'pass' : 'fail',
    `${cacheLat.length} responses, p95 ${p95c.toFixed(0)} ms`,
  );
  const slowest = polls.length ? Math.max(...polls.map((r) => r.latencyMs)) : 0;
  add(
    'render-timeout',
    `No request waits longer than the ${RENDER_TIMEOUT_MS / 1000}s render timeout`,
    slowest <= RENDER_TIMEOUT_MS + 2_000 ? 'pass' : 'fail',
    `slowest request ${(slowest / 1000).toFixed(1)}s`,
  );

  const serverDownloads = run.events.filter((e) => e.type === 'image-download').length;
  const diff = Math.abs(serverDownloads - run.records.length);
  add(
    'client-server-consistency',
    'Client request count matches the server image-download events',
    diff <= 3 ? 'pass' : 'fail',
    `client ${run.records.length}, server ${serverDownloads} (difference ${diff})`,
  );

  // ── Render load ────────────────────────────────────────────────────────
  const intervals = renderEvents
    .map((e) => ({ s: e.t - e.durMs, e: e.t }))
    .sort((a, b) => a.s - b.s);
  const points: Array<[number, number]> = [];
  for (const iv of intervals) {
    points.push([iv.s, 1], [iv.e, -1]);
  }
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let cur = 0;
  let maxConcurrent = 0;
  let busy = 0;
  let contended = 0;
  let last = points[0]?.[0] ?? 0;
  for (const [t, delta] of points) {
    const span = t - last;
    if (cur >= 1) busy += span;
    if (cur >= 2) contended += span;
    cur += delta;
    maxConcurrent = Math.max(maxConcurrent, cur);
    last = t;
  }
  const byMode: LoadStats['byMode'] = {};
  for (const s of deviceStats) {
    const m = (byMode[s.mode] ??= { events: 0, msTotal: 0, full: 0, checks: 0 });
    m.events += s.renderEvents;
    m.msTotal += s.renderMsTotal;
    m.full += s.fullRenders;
    m.checks += s.skippedChecks;
  }
  const load: LoadStats = {
    renderEventsTotal: renderEvents.length,
    byMode,
    durationMs: latency(renderEvents.map((e) => e.durMs)),
    busyFraction: busy / totalMs,
    maxConcurrent,
    contendedFraction: contended / totalMs,
  };

  // ── Resources ──────────────────────────────────────────────────────────
  const containers = [...new Set(run.resources.map((r) => r.container))];
  const resources: ResourceSummary[] = containers.map((c) => {
    const rs = run.resources.filter((r) => r.container === c).sort((a, b) => a.t - b.t);
    const cpu = rs.map((r) => r.cpuPct);
    const mem = rs.map((r) => r.memMiB);
    return {
      container: c,
      cpuAvg: mean(cpu),
      cpuP95: percentile(cpu, 95),
      cpuMax: cpu.length ? Math.max(...cpu) : Number.NaN,
      memFirst: mem[0] ?? Number.NaN,
      memAvg: mean(mem),
      memMax: mem.length ? Math.max(...mem) : Number.NaN,
      memLast: mem[mem.length - 1] ?? Number.NaN,
      cpuSeries: downsample(cpu, 60),
      memSeries: downsample(mem, 60),
    };
  });
  const backend = resources.find((r) => r.container.includes('backend'));
  if (backend) {
    const rs = run.resources
      .filter((r) => r.container === backend.container)
      .sort((a, b) => a.t - b.t)
      .map((r) => r.memMiB);
    const q = Math.max(1, Math.floor(rs.length / 4));
    const growth = mean(rs.slice(-q)) - mean(rs.slice(0, q));
    const pctGrowth = growth / (mean(rs.slice(0, q)) || 1);
    add(
      'backend-memory',
      'Backend memory does not keep growing',
      rs.length < 8 ? 'skip' : growth > 100 && pctGrowth > 0.5 ? 'warn' : 'pass',
      rs.length < 8
        ? 'too few samples'
        : `first quarter avg ${mean(rs.slice(0, q)).toFixed(0)} MiB, last quarter avg ${mean(rs.slice(-q)).toFixed(0)} MiB (${growth >= 0 ? '+' : ''}${growth.toFixed(0)} MiB)`,
    );
  }

  // ── Edit propagation (informational) ───────────────────────────────────
  const propagation: PropagationRow[] = [];
  for (const m of run.marks.filter((x) => x.what.startsWith('edit'))) {
    for (const d of devices.filter((x) => x.dashboardId === m.dashboardId)) {
      const recs = polled(d).filter((r) => r.status === 200);
      const before = [...recs].reverse().find((r) => r.t < m.t)?.etag ?? null;
      const fresh = recs.find((r) => r.t >= m.t && r.etag !== null && r.etag !== before);
      propagation.push({
        device: d.key,
        mode: d.mode,
        mark: m.what,
        secondsToFreshImage: fresh ? (fresh.t + fresh.latencyMs - m.t) / 1000 : null,
      });
    }
  }

  // ── Remote widgets (informational, not pass/fail) ──────────────────────
  const remote: RemoteStats[] = [];
  for (const [name, id] of Object.entries(scenario.remoteWidgets)) {
    const ev = run.events.filter((e) => e.widgetId === id);
    const errs = ev.filter((e) => e.type === 'widget-fetch-error');
    remote.push({
      widget: name,
      ok: ev.filter((e) => e.type === 'widget-fetch-success').length,
      errors: errs.length,
      sampleError: errs[0]?.description.slice(0, 200),
    });
  }

  // ── Heatmap: render events per minute per device ───────────────────────
  const minutes = Math.ceil(totalMs / 60_000);
  const heatmap: Record<string, number[]> = {};
  for (const d of devices) {
    const row = new Array<number>(minutes).fill(0);
    for (const e of eventsOf(d)) {
      const i = Math.min(minutes - 1, Math.max(0, Math.floor((e.t - run.startedAt) / 60_000)));
      row[i] = (row[i] ?? 0) + 1;
    }
    heatmap[d.key] = row;
  }
  return {
    assertions,
    devices: deviceStats,
    load,
    resources,
    db: {
      startBytes: run.fs[0]?.dbBytes ?? 0,
      endBytes: run.fs[run.fs.length - 1]?.dbBytes ?? 0,
      walMaxBytes: run.fs.length ? Math.max(...run.fs.map((f) => f.walBytes)) : 0,
    },
    propagation,
    remote,
    heatmap,
  };
}
