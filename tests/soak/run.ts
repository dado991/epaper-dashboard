/**
 * Render-mode soak test: a fleet of virtual devices (default 30, half lazy and
 * half scheduled, with varied screen types, resolutions, conversions and image
 * formats) against a live, throwaway instance of the agent stack, ending in a
 * pass/fail report and a load report.
 *
 *   npm run soak                          # 15 minutes, 30 devices, own throwaway stack
 *   npm run soak -- --duration 30m
 *   npm run soak -- --smoke               # 2 minutes, to check the harness itself
 *   npm run soak -- --devices 12          # smaller fleet
 *   npm run soak -- --herd                # all devices wake within 3 s (worst case)
 *   npm run soak -- --reuse               # use an already running soak stack (no up/down)
 *   npm run soak -- --keep                # leave the stack and its data after the run
 *
 * Repeatable by design: the fleet, every device's request cadence and the
 * mid-run actions come from a fixed seed (default 1, `--seed N` to change it)
 * and fixed fractions of the duration. The one wall-clock dependency is the
 * schedule switch, which the schedule API only allows on quarter hours; the
 * runner waits for the right quarter hour so the switch happens at the same
 * offset into every run (`--no-align` starts at once instead; smoke does that).
 * Remote content (the random picsum image, live weather) and network timing
 * cannot be made identical.
 *
 * The stack is docker-compose.agent.yml under project "epaper-dashboard-soak",
 * ports 48080-48082, data in .agent-soak-data/ (recreated every run). It never
 * touches the dev stack or the .agent-data sandbox. Auth is disabled.
 * Reports go to .agents/soak/<timestamp>/.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Api, sleep } from './api.js';
import { analyze, type RunData } from './analyze.js';
import {
  ADMIN_BASE,
  assertSafeTarget,
  DB_PATH,
  DEFAULT_SCHEDULER_INTERVAL_MS,
  IMAGE_BASE,
  REPORT_ROOT,
} from './config.js';
import { renderMarkdown, writeArtifacts } from './report.js';
import { activateFleet, createFleet, nextQuarterHour, prepareScenario } from './scenario.js';
import { buildFleet, DEFAULT_COLD_START_SPREAD_MS, HERD_SPREAD_MS, planHash } from './fleet.js';
import { Sampler } from './sampler.js';
import { Simulator } from './simulator.js';
import { containerNames, setLogLevel, stackDown, stackUp } from './stack.js';
import type { TimelineMark } from './types.js';

function parseDurationMs(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m)?$/.exec(s.trim());
  if (!m) throw new Error(`invalid --duration "${s}" (examples: 15m, 90s)`);
  return Number(m[1]) * (m[2] === 's' ? 1_000 : 60_000);
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      duration: { type: 'string', default: '15m' },
      smoke: { type: 'boolean', default: false },
      reuse: { type: 'boolean', default: false },
      keep: { type: 'boolean', default: false },
      'scheduler-interval-ms': { type: 'string', default: String(DEFAULT_SCHEDULER_INTERVAL_MS) },
      'cache-p95-ms': { type: 'string', default: '500' },
      'log-level': { type: 'string', default: 'debug' },
      devices: { type: 'string', default: '30' },
      seed: { type: 'string', default: '1' },
      herd: { type: 'boolean', default: false },
      'no-align': { type: 'boolean', default: false },
    },
  });
  setLogLevel(values['log-level']);
  assertSafeTarget();
  const durationMs = parseDurationMs(values.smoke ? '2m' : values.duration);
  if (!values.smoke && (durationMs < 60_000 || durationMs > 60 * 60_000)) {
    throw new Error('--duration must be between 1m and 60m');
  }
  const schedulerIntervalMs = Number(values['scheduler-interval-ms']);
  const deviceCount = Number(values.devices);
  const seed = Number(values.seed);
  if (!Number.isInteger(deviceCount) || deviceCount < 6 || deviceCount > 60) {
    throw new Error('--devices must be an integer between 6 and 60');
  }
  if (!Number.isInteger(seed) || seed < 0) throw new Error('--seed must be a non-negative integer');
  // Smoke starts at once: waiting for a quarter hour would dwarf a 2 minute run.
  const align = !values['no-align'] && !values.smoke;
  const spreadMs = values.herd
    ? HERD_SPREAD_MS
    : Math.min(DEFAULT_COLD_START_SPREAD_MS, Math.round(durationMs * 0.2));
  // The cold start has to finish before the schedules first switch.
  // The first render of every device has to finish inside this window; under a
  // herd the single render worker needs about a second per device.
  const coldWindowMs = spreadMs + 60_000;
  const switchOffsetMs = Math.min(
    14 * 60_000,
    Math.max(Math.round(durationMs * 0.45), coldWindowMs + 30_000),
  );
  const command = `npm run soak -- ${process.argv.slice(2).join(' ')}`.trim();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(REPORT_ROOT, stamp);
  mkdirSync(outDir, { recursive: true });

  let aborted = false;
  process.once('SIGINT', () => {
    console.log('\n[soak] interrupted, finishing early and writing the report');
    aborted = true;
  });

  const managed = !values.reuse;
  let exitCode: number;
  try {
    if (managed) {
      console.log('[soak] building and starting the stack (first build can take a few minutes)...');
      await stackUp(schedulerIntervalMs);
    }

    const api = new Api(ADMIN_BASE);
    const sampler = new Sampler(DB_PATH, containerNames());
    const baselineEventId = sampler.maxEventId();

    console.log('[soak] creating widgets and dashboards...');
    const prepared = await prepareScenario(api);

    // Fix the moment of the schedule switch (a wall-clock quarter hour) and,
    // when aligning, start the timed phase exactly `switchOffsetMs` before it.
    const creationBudgetMs = 45_000;
    const boundary = align
      ? nextQuarterHour(Date.now() + switchOffsetMs + creationBudgetMs)
      : nextQuarterHour(Date.now() + switchOffsetMs);
    const plannedStart = align ? boundary - switchOffsetMs : Date.now() + 10_000;
    if (align) {
      const waitMs = plannedStart - creationBudgetMs - Date.now();
      console.log(
        `[soak] aligning to the quarter hour ${new Date(boundary).toISOString()}: waiting ${(Math.max(0, waitMs) / 60_000).toFixed(1)} min so the schedule switch lands ${(switchOffsetMs / 60_000).toFixed(1)} min into the run`,
      );
      await sleepUntil(plannedStart - creationBudgetMs, () => aborted);
    }

    console.log(`[soak] creating ${deviceCount} devices (seed ${seed})...`);
    const specs = buildFleet(deviceCount, seed, spreadMs);
    const scenario = await createFleet(
      api,
      prepared,
      specs,
      seed,
      boundary,
      plannedStart,
      durationMs,
    );
    await sleepUntil(plannedStart, () => aborted);
    // Scheduled devices become scheduled only now, so the scheduler cannot
    // pre-warm them before their first request.
    await activateFleet(api, scenario.devices);

    const simulator = new Simulator(IMAGE_BASE, scenario.devices);
    const marks: TimelineMark[] = [];
    let burst: RunData['burst'];

    const startedAt = Date.now();
    const switchTimes = new Map<number, number>();
    for (const d of scenario.devices) {
      for (const sw of d.switches) switchTimes.set(sw.t, (switchTimes.get(sw.t) ?? 0) + 1);
    }
    for (const [t, n] of switchTimes) {
      if (t >= startedAt && t <= startedAt + durationMs) {
        marks.push({ t, what: `schedule switch (${n} devices)` });
      }
    }
    sampler.start();
    simulator.start(startedAt);
    console.log(
      `[soak] running for ${(durationMs / 60_000).toFixed(1)} min; report goes to ${outDir}`,
    );

    // Mid-run actions: an edit that makes DA stale, then an edit to DB followed
    // by a burst of simultaneous requests to check render coalescing.
    const actions = (async () => {
      await sleepUntil(startedAt + durationMs * 0.35, () => aborted);
      if (aborted) return;
      await api.json('PATCH', `/api/widgets/${scenario.editable.textA}`, {
        config: { text: `Soak dashboard A v1 ${new Date().toISOString()}` },
      });
      marks.push({
        t: Date.now(),
        what: 'edit label widget on dashboard A',
        dashboardId: scenario.dashboards.DA,
      });

      await sleepUntil(startedAt + durationMs * 0.6, () => aborted);
      if (aborted) return;
      await api.json('PATCH', `/api/widgets/${scenario.editable.textB}`, {
        config: { text: `Soak dashboard B v1 ${new Date().toISOString()}` },
      });
      marks.push({
        t: Date.now(),
        what: 'edit label widget on dashboard B',
        dashboardId: scenario.dashboards.DB,
      });
      // A regular lazy device showing dashboard B: its cache is stale, so the
      // burst should cost one render in total.
      const target = scenario.devices.find(
        (d) => d.mode === 'lazy' && !d.chaotic && d.dashboardKey === 'DB',
      );
      if (target) {
        const n = 5;
        const w = await simulator.burst(target, n);
        burst = { deviceKey: target.key, start: w.start, end: w.end, n };
        marks.push({ t: w.start, what: `burst of ${n} simultaneous requests from ${target.key}` });
      }
    })();

    // Progress line once a minute.
    const progress = setInterval(() => {
      const mins = ((Date.now() - startedAt) / 60_000).toFixed(1);
      console.log(`[soak] +${mins} min, ${simulator.records.length} requests so far`);
    }, 60_000);

    await sleepUntil(startedAt + durationMs, () => aborted);
    clearInterval(progress);
    await actions.catch((err: unknown) => console.error('[soak] mid-run action failed:', err));
    await simulator.stop();
    // Let in-flight renders finish and the fire-and-forget trace events land.
    await sleep(8_000);
    const endedAt = Date.now();
    sampler.stop();

    const run: RunData = {
      startedAt,
      endedAt,
      schedulerIntervalMs,
      cacheP95BudgetMs: Number(values['cache-p95-ms']),
      scenario,
      records: simulator.records,
      transitions: sampler.transitions,
      resources: sampler.resources,
      fs: sampler.fs,
      events: sampler.readEvents(baselineEventId),
      marks,
      burst,
      state: sampler.snapshotState(),
      config: {
        seed,
        devices: deviceCount,
        durationMs,
        herd: values.herd,
        align,
        command,
        planHash: planHash(scenario.devices),
        plannedRequests: scenario.devices.reduce((n, d) => n + d.plan.length, 0),
      },
      coldWindowMs,
    };
    sampler.close();
    const analysis = analyze(run);
    const md = renderMarkdown(run, analysis, outDir);
    writeArtifacts(outDir, run, analysis, md);

    const failed = analysis.assertions.filter((a) => a.status === 'fail');
    console.log(md.split('\n').slice(0, 6).join('\n'));
    for (const a of failed) console.log(`[soak] FAIL ${a.title}: ${a.detail}`);
    console.log(`[soak] report: ${path.join(outDir, 'report.html')}`);
    exitCode = failed.length === 0 ? 0 : 1;
  } finally {
    if (managed) {
      console.log(
        values.keep ? '[soak] keeping the stack (--keep)' : '[soak] stopping the stack...',
      );
      if (!values.keep) await stackDown(schedulerIntervalMs, outDir, false);
    }
  }
  return exitCode;
}

async function sleepUntil(t: number, shouldStop: () => boolean): Promise<void> {
  while (!shouldStop() && Date.now() < t) await sleep(Math.min(500, Math.max(1, t - Date.now())));
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error('[soak] failed:', err);
    process.exit(2);
  },
);
