import { DASHBOARD_SPECS, RENDER_TIMEOUT_MS } from './config.js';
import type { Scenario } from './scenario.js';
import type {
  Assertion,
  CacheTransition,
  DashKey,
  ImageCheck,
  DeviceRuntime,
  FsSample,
  RequestRecord,
  ResourceSample,
  ScheduleSwitch,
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
  /** How this run was configured, so it can be repeated. */
  config: {
    seed: number;
    devices: number;
    durationMs: number;
    herd: boolean;
    align: boolean;
    command: string;
    /** Fingerprint of the static request plan: equal hashes mean identical schedules. */
    planHash: string;
    plannedRequests: number;
  };
  /** After this long a device's first dashboard should have settled (cold start). */
  coldWindowMs: number;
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
  profileId: string;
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

export interface ProfileStats {
  id: string;
  label: string;
  devices: string[];
  requests: number;
  /** Mean size of served images (200 responses), bytes. */
  avgImageBytes: number;
  renderEvents: number;
  fullRenders: number;
  renderMs: LatencyStats;
  /** Distinct images checked against the profile, and how many failed. */
  imagesChecked: number;
  imagesBad: number;
  /** Fewest and most gray levels / colors seen in a checked image. */
  levelsMin: number;
  levelsMax: number;
}

export interface ScheduleStats {
  /** Polls planned for the run, polls actually sent, polls that started over 2 s late. */
  planned: number;
  sent: number;
  late: number;
  maxLateMs: number;
}

export interface Analysis {
  assertions: Assertion[];
  devices: DeviceStats[];
  profiles: ProfileStats[];
  schedule: ScheduleStats;
  load: LoadStats;
  resources: ResourceSummary[];
  db: { startBytes: number; endBytes: number; walMaxBytes: number };
  propagation: PropagationRow[];
  remote: RemoteStats[];
  /** Render events per minute per device (index = minute since start). */
  heatmap: Record<string, number[]>;
}

const RENDER_SOURCES = new Set(['rendered', 'render-skipped', 'cache-fallback']);
/** Dashboards with a datetime widget: their content changes every minute. */
const CLOCK_DASHBOARDS = new Set<DashKey>(['DA', 'DC']);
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
  const medianDur = renderEvents.length
    ? percentile(
        renderEvents.map((e) => e.durMs),
        50,
      )
    : 0;
  const nScheduled = devices.filter((d) => d.mode === 'scheduled').length;
  // A scheduler tick renders its due targets one after another, so a target can
  // wait for the others of the same tick.
  const tickSpan = Math.min(60_000, nScheduled * medianDur);
  const idOf = (k: DashKey): number => scenario.dashboards[k];
  const keyOfId = new Map<number, DashKey>(
    (Object.entries(scenario.dashboards) as Array<[DashKey, number]>).map(([k, id]) => [id, k]),
  );
  const pairIds = (d: DeviceRuntime): number[] =>
    d.altDashboardId !== undefined ? [d.dashboardId, d.altDashboardId] : [d.dashboardId];
  /** The dashboard a device is showing at time `t`, following its schedule. */
  const activeKeyAt = (d: DeviceRuntime, t: number): DashKey => {
    let k = d.initialKey;
    for (const sw of d.switches) if (sw.t <= t) k = sw.toKey;
    return k;
  };
  const eventsOf = (d: DeviceRuntime, dashboardId?: number): RenderEvent[] =>
    renderEvents.filter(
      (e) => e.deviceId === d.id && (dashboardId === undefined || e.dashboardId === dashboardId),
    );
  const editMarks = run.marks.filter(
    (m) => m.what.startsWith('edit') && m.dashboardId !== undefined,
  );
  /** Edits that changed what this device was showing when they happened. */
  const staleMarksFor = (d: DeviceRuntime): TimelineMark[] =>
    editMarks.filter((m) => idOf(activeKeyAt(d, m.t)) === m.dashboardId);
  const switchesIn = (d: DeviceRuntime): ScheduleSwitch[] =>
    d.switches.filter((x) => x.t >= run.startedAt && x.t <= run.endedAt);
  const polled = (d: DeviceRuntime): RequestRecord[] =>
    run.records.filter((r) => r.deviceKey === d.key && isPoll(r)).sort((a, b) => a.t - b.t);
  const transitionsOf = (d: DeviceRuntime, dashboardId?: number): CacheTransition[] =>
    run.transitions.filter(
      (t) =>
        t.deviceId === d.id &&
        (dashboardId === undefined
          ? pairIds(d).includes(t.dashboardId)
          : t.dashboardId === dashboardId),
    );
  /** True when the (dashboard, device) pair had never been rendered before `t`. */
  const coldAt = (d: DeviceRuntime, dashboardId: number, t: number): boolean =>
    !renderEvents.some((e) => e.deviceId === d.id && e.dashboardId === dashboardId && e.t < t);
  const switchLimit = 2 * tick + tickSpan + 3 * maxDur + 10_000;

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
      profileId: d.profile.id,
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
    // A 503, a client timeout or a cache-fallback (the endpoint gave up waiting
    // after its render timeout and served the previous image) means a render was
    // started but did not finish in time; it keeps running and completes after
    // the response, so it still belongs to that request.
    const abandoned = recs.filter(
      (r) => r.status === 503 || r.status === 0 || r.source === 'cache-fallback',
    );

    // L-attrib: every render of a lazy device must be caused by one of its own requests.
    const TOL = 3_000;
    const LATE_TOL = 20_000;
    const unmatched = eventsOf(d).filter(
      (e) =>
        !attempts.some((r) => r.t - TOL <= e.t && e.t <= r.t + r.latencyMs + TOL) &&
        !abandoned.some((r) => r.t - TOL <= e.t && e.t <= r.t + r.latencyMs + LATE_TOL),
    );
    add(
      `${d.key}-attrib`,
      `${d.key} (lazy): scheduler never renders it`,
      unmatched.length === 0 ? 'pass' : 'fail',
      `${eventsOf(d).length} render events, ${unmatched.length} not explained by a request of this device`,
    );

    // L-floor: render checks are at least the floor apart, except across an
    // edit (the cache went stale) or a schedule switch (a different cache row).
    const checks: RequestRecord[] = [];
    for (const r of attempts.filter((x) => x.source !== 'cache-fallback')) {
      const prev = checks[checks.length - 1];
      // Requests of one burst share a single render check.
      if (prev && r.t < prev.t + prev.latencyMs + TOL) continue;
      checks.push(r);
    }
    const cuts = [...staleMarksFor(d).map((m) => m.t), ...switchesIn(d).map((x) => x.t)];
    let violations = 0;
    let pairs = 0;
    let minGap = Number.POSITIVE_INFINITY;
    for (let i = 1; i < checks.length; i++) {
      const a = checks[i - 1]!;
      const b = checks[i]!;
      const aEnd = a.t + a.latencyMs;
      const bEnd = b.t + b.latencyMs;
      // From the start of the first request: a switch or edit while it was in
      // flight already changes which cache row the next request reads.
      if (cuts.some((c) => c > a.t && c <= bEnd)) continue;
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
        ? 'fewer than two comparable render checks observed'
        : `${pairs} consecutive pairs, ${violations} closer than the floor, shortest gap ${(minGap / 1000).toFixed(1)}s`,
    );

    // L-stale: the first request after an edit renders, even inside the floor.
    for (const m of staleMarksFor(d)) {
      const first = recs.find((r) => r.t >= m.t);
      if (!first || first.status === 0) continue;
      // A schedule switch in between makes a different cache row answer.
      if (switchesIn(d).some((x) => x.t > m.t && x.t <= first.t)) continue;
      add(
        `${d.key}-stale-${m.t}`,
        `${d.key} (lazy): first request after "${m.what}" renders a new image`,
        first.source === 'rendered' ? 'pass' : 'fail',
        `X-Render-Source=${first.source ?? 'none'} (HTTP ${first.status}) ${((first.t - m.t) / 1000).toFixed(1)}s after the edit`,
      );
    }

    // L-switch: the first request after the schedule switches to a dashboard
    // never rendered for this device must render it.
    const sw = switchesIn(d);
    for (const [i, s] of sw.entries()) {
      const toId = idOf(s.toKey);
      if (!coldAt(d, toId, s.t)) continue;
      const first = recs.find((r) => r.t >= s.t);
      const next = sw[i + 1];
      if (!first || first.status === 0 || (next && first.t >= next.t)) continue;
      add(
        `${d.key}-switch-${s.t}`,
        `${d.key} (lazy): first request after the schedule switch to ${s.toKey} renders it`,
        first.source === 'rendered' ? 'pass' : 'fail',
        `X-Render-Source=${first.source ?? 'none'} (HTTP ${first.status}) ${((first.t - s.t) / 1000).toFixed(1)}s after the switch`,
      );
    }
  }

  // ── Scheduled assertions ───────────────────────────────────────────────
  for (const d of devices.filter((x) => x.mode === 'scheduled')) {
    const recs = polled(d);
    const nonCache = recs.filter((r) => r.source !== null && RENDER_SOURCES.has(r.source));
    // The endpoint may render once per dashboard the device has shown (a cold cache row).
    const shown = new Set<DashKey>([d.initialKey, ...switchesIn(d).map((x) => x.toKey)]);
    add(
      `${d.key}-endpoint`,
      `${d.key} (scheduled): /image renders only on a cold cache row`,
      nonCache.length <= shown.size ? 'pass' : 'fail',
      `${nonCache.length} responses triggered a render check; ${shown.size} dashboard(s) shown, so at most ${shown.size} expected`,
    );

    // S-cold + S-cadence, one pair (dashboard, device) at a time.
    const cuts = switchesIn(d).map((x) => x.t);
    let cadencePairs = 0;
    let cadenceBad = 0;
    const gaps: number[] = [];
    const bounds: string[] = [];
    for (const pairId of pairIds(d)) {
      const key = keyOfId.get(pairId)!;
      const ev = eventsOf(d, pairId).sort((a, b) => a.t - b.t);
      if (ev.length === 0) continue;
      const cadenceS = Math.max(DASHBOARD_SPECS[key].refreshSeconds, d.floorSeconds);
      const lower = cadenceS * 1000 - maxDur - 1_500;
      const upper = cadenceS * 1000 + tick + tickSpan + 2 * maxDur + 5_000;
      bounds.push(
        `${key}: ${cadenceS}s in [${(lower / 1000).toFixed(0)}s, ${(upper / 1000).toFixed(0)}s]`,
      );
      const marks = editMarks.filter((m) => m.dashboardId === pairId);
      const between = (a: number, b: number): boolean =>
        marks.some((m) => m.t > a && m.t <= b) || cuts.some((c) => c > a && c <= b);

      // The cold start of a pair must cost exactly one render. The endpoint
      // renders on the cache miss; the scheduler must then see a fresh row and
      // leave it alone until the cadence elapses.
      const first = ev[0]!;
      const second = ev[1];
      const initial = d.initialKey === key;
      const anchor = initial
        ? run.startedAt
        : (switchesIn(d).find((x) => x.toKey === key)?.t ?? run.startedAt);
      const window = initial ? run.coldWindowMs : 60_000;
      const coldPair =
        second !== undefined && first.t - anchor < window && !between(first.t, second.t);
      add(
        `${d.key}-cold-${key}`,
        `${d.key} (scheduled): the cold start of ${key} costs one render, not two`,
        !coldPair ? 'pass' : second.t - first.t >= lower ? 'pass' : 'fail',
        !coldPair
          ? `${ev.length} render event(s), no early repeat`
          : `second render ${((second.t - first.t) / 1000).toFixed(1)}s after the first (cadence ${cadenceS}s)`,
      );

      for (let i = 1; i < ev.length; i++) {
        const a = ev[i - 1]!;
        const b = ev[i]!;
        if (between(a.t, b.t)) continue;
        // Already judged by the cold-start check above.
        if (i === 1 && coldPair) continue;
        cadencePairs++;
        const gap = b.t - a.t;
        gaps.push(gap);
        if (gap < lower || gap > upper) cadenceBad++;
      }
    }
    add(
      `${d.key}-cadence`,
      `${d.key} (scheduled): render checks follow max(dashboard interval, floor)`,
      cadencePairs === 0 ? 'skip' : cadenceBad === 0 ? 'pass' : 'fail',
      cadencePairs === 0
        ? `run too short to observe two comparable checks (${bounds.join('; ')})`
        : `${cadencePairs} gaps, ${cadenceBad} out of bounds (${bounds.join('; ')}); observed min ${(Math.min(...gaps) / 1000).toFixed(1)}s, median ${(percentile(gaps, 50) / 1000).toFixed(1)}s, max ${(Math.max(...gaps) / 1000).toFixed(1)}s`,
    );

    // S-switch: after a schedule switch to a dashboard never rendered for this
    // device, the scheduler (or the endpoint, on a miss) must render it soon.
    for (const s of switchesIn(d)) {
      const toId = idOf(s.toKey);
      if (!coldAt(d, toId, s.t)) continue;
      const ev = eventsOf(d, toId).find((e) => e.t >= s.t - 2_000);
      if (!ev && run.endedAt - s.t < switchLimit) continue;
      const delta = ev ? ev.t - s.t : null;
      add(
        `${d.key}-switch-${s.t}`,
        `${d.key} (scheduled): schedule switch to ${s.toKey} is pre-warmed`,
        delta !== null && delta <= switchLimit ? 'pass' : 'fail',
        delta === null
          ? 'no render of the new dashboard before the end of the run'
          : `rendered ${(delta / 1000).toFixed(1)}s after the switch (limit ${(switchLimit / 1000).toFixed(0)}s)`,
      );
    }

    // S-stale: an edit makes the scheduler re-render within a couple of ticks.
    const allowed = 2 * tick + tickSpan + 3 * maxDur + 10_000;
    for (const m of staleMarksFor(d)) {
      const full = transitionsOf(d, m.dashboardId!).find((t) => t.kind === 'full' && t.t >= m.t);
      if (!full && run.endedAt - m.t < allowed) continue;
      if (switchesIn(d).some((x) => x.t > m.t && x.t <= m.t + allowed)) continue;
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

  // ── Schedule coverage ──────────────────────────────────────────────────
  const chaoticDevices = devices.filter((d) => d.chaotic);
  const switchCount = chaoticDevices.reduce((n, d) => n + switchesIn(d).length, 0);
  add(
    'schedule-coverage',
    'The schedule switched the dashboard of the chaotic devices during the run',
    chaoticDevices.length === 0 ? 'skip' : switchCount > 0 ? 'pass' : 'warn',
    chaoticDevices.length === 0
      ? 'no chaotic devices'
      : switchCount > 0
        ? `${switchCount} switches across ${chaoticDevices.length} devices (windows: ${[...new Set(chaoticDevices.map((d) => d.scheduleWindow))].join(', ')})`
        : 'no schedule boundary fell inside this run, so switching was not exercised (run with alignment on, or a longer duration)',
  );

  // ── Skip path: an unchanged dashboard should only be re-checked ─────────
  // A render check whose fingerprint matches the cached one skips the
  // screenshot. If many repeat checks happened and none was skipped, the
  // dashboard data changes on every check (for example a widget stamping a
  // timestamp). Only repeat checks count: the first render of a (dashboard,
  // device) pair can never be a skip, and neither can the render that follows
  // an edit, which marks the cache stale on purpose.
  for (const key of ['DA', 'DB', 'DC', 'DD'] as const) {
    const id = idOf(key);
    const marks = editMarks.filter((m) => m.dashboardId === id);
    let repeats = 0;
    let skipped = 0;
    let afterEdit = 0;
    const byDevice = new Map<number, CacheTransition[]>();
    for (const t of run.transitions) {
      if (t.dashboardId !== id) continue;
      const list = byDevice.get(t.deviceId) ?? [];
      list.push(t);
      byDevice.set(t.deviceId, list);
    }
    for (const list of byDevice.values()) {
      list.sort((x, y) => x.t - y.t);
      let lastCheckT = 0;
      for (const t of list) {
        if (t.kind === 'first') {
          lastCheckT = t.t;
          continue;
        }
        if (t.kind !== 'full' && t.kind !== 'check') continue;
        // An edit between the previous check and this render explains a full render.
        const edited = marks.some((m) => m.t > lastCheckT - 2_000 && m.t <= t.t);
        lastCheckT = t.t;
        if (t.kind === 'check') {
          repeats++;
          skipped++;
        } else if (edited) {
          afterEdit++;
        } else {
          repeats++;
        }
      }
    }
    if (repeats < 4) continue;
    if (CLOCK_DASHBOARDS.has(key)) {
      // The clock changes the content every minute, so a full render on each
      // check is the correct outcome, not a missed skip.
      add(
        `skip-path-${key}`,
        `Dashboard ${key}: shows a clock, so every check re-renders (expected)`,
        'skip',
        `${repeats} repeat checks: ${repeats - skipped} full renders, ${skipped} skipped`,
      );
      continue;
    }
    add(
      `skip-path-${key}`,
      `Dashboard ${key}: unchanged re-checks skip the screenshot`,
      skipped > 0 ? 'pass' : 'warn',
      `${repeats} repeat checks (first renders and ${afterEdit} edit-induced renders excluded): ${repeats - skipped} full renders, ${skipped} skipped`,
    );
  }

  // ── Served images match the device profile ──────────────────────────────
  const profileOf = new Map(devices.map((d) => [d.key, d.profile]));
  const imagesByProfile = new Map<string, Array<{ device: string; check: ImageCheck }>>();
  for (const r of run.records) {
    const pr = profileOf.get(r.deviceKey);
    if (!r.image || !pr) continue;
    const list = imagesByProfile.get(pr.id) ?? [];
    list.push({ device: r.deviceKey, check: r.image });
    imagesByProfile.set(pr.id, list);
  }
  for (const pr of [...new Map(devices.map((d) => [d.profile.id, d.profile])).values()]) {
    const list = imagesByProfile.get(pr.id) ?? [];
    const bad = list.filter((x) => !x.check.ok);
    add(
      `image-${pr.id}`,
      `Images for ${pr.id} match the profile (size, format, color depth)`,
      list.length === 0 ? 'skip' : bad.length === 0 ? 'pass' : 'fail',
      list.length === 0
        ? 'no image was validated'
        : bad.length === 0
          ? `${list.length} distinct images checked, e.g. ${list[0]!.check.summary}`
          : `${bad.length} of ${list.length} images wrong; ${bad[0]!.device}: ${bad[0]!.check.problems.join('; ')}`,
    );
  }

  // ── Planned versus actual request times ─────────────────────────────────
  const sentPolls = run.records.filter((r) => r.kind === 'poll');
  const lateness = sentPolls.filter((r) => r.plannedT !== undefined).map((r) => r.t - r.plannedT!);
  const schedule: ScheduleStats = {
    planned: run.config.plannedRequests,
    sent: sentPolls.length,
    late: lateness.filter((l) => l > 2_000).length,
    maxLateMs: lateness.length ? Math.max(...lateness) : 0,
  };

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

  const allowedPairs = new Set(devices.flatMap((d) => pairIds(d).map((p) => `${p}:${d.id}`)));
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
  const tolerance = Math.max(3, Math.ceil(run.records.length * 0.01));
  add(
    'client-server-consistency',
    'Client request count matches the server image-download events',
    diff <= tolerance ? 'pass' : 'fail',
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
    for (const d of devices.filter((x) => idOf(activeKeyAt(x, m.t)) === m.dashboardId)) {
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
  // ── Per profile ────────────────────────────────────────────────────────
  const profileIds = [...new Set(devices.map((d) => d.profile.id))];
  const profiles: ProfileStats[] = profileIds.map((id) => {
    const ds = devices.filter((d) => d.profile.id === id);
    const recs = ds.flatMap((d) => polled(d));
    const served = recs.filter((r) => r.status === 200 && r.bytes > 0).map((r) => r.bytes);
    const ev = ds.flatMap((d) => eventsOf(d));
    const stats = deviceStats.filter((s) => s.profileId === id);
    const imgs = imagesByProfile.get(id) ?? [];
    const lv = imgs.map((x) => x.check.levels).filter((n) => n > 0);
    return {
      id,
      label: ds[0]!.profile.label,
      devices: ds.map((d) => d.key),
      requests: recs.length,
      avgImageBytes: mean(served),
      renderEvents: ev.length,
      fullRenders: stats.reduce((n, s) => n + s.fullRenders, 0),
      renderMs: latency(ev.map((e) => e.durMs)),
      imagesChecked: imgs.length,
      imagesBad: imgs.filter((x) => !x.check.ok).length,
      levelsMin: lv.length ? Math.min(...lv) : 0,
      levelsMax: lv.length ? Math.max(...lv) : 0,
    };
  });

  return {
    assertions,
    devices: deviceStats,
    profiles,
    schedule,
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
