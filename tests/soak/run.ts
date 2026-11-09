/**
 * Render-mode soak test: 3 lazy + 3 scheduled virtual devices against a live,
 * throwaway instance of the agent stack, for 10 to 30 minutes, ending in a
 * pass/fail report and a load report.
 *
 *   npm run soak                          # 15 minutes, own throwaway stack
 *   npm run soak -- --duration 30m
 *   npm run soak -- --smoke               # 2 minutes, to check the harness itself
 *   npm run soak -- --reuse               # use an already running soak stack (no up/down)
 *   npm run soak -- --keep                # leave the stack and its data after the run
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
import { setupScenario } from './scenario.js';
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
    },
  });
  setLogLevel(values['log-level']);
  assertSafeTarget();
  const durationMs = parseDurationMs(values.smoke ? '2m' : values.duration);
  if (!values.smoke && (durationMs < 60_000 || durationMs > 60 * 60_000)) {
    throw new Error('--duration must be between 1m and 60m');
  }
  const schedulerIntervalMs = Number(values['scheduler-interval-ms']);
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

    console.log('[soak] creating widgets, dashboards and 6 devices...');
    const scenario = await setupScenario(api);

    const simulator = new Simulator(IMAGE_BASE, scenario.devices);
    const marks: TimelineMark[] = [];
    let burst: RunData['burst'];

    const startedAt = Date.now();
    sampler.start();
    simulator.start();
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
      const l2 = scenario.devices.find((d) => d.key === 'L2');
      if (l2) {
        const n = 5;
        const w = await simulator.burst(l2, n);
        burst = { deviceKey: l2.key, start: w.start, end: w.end, n };
        marks.push({ t: w.start, what: `burst of ${n} simultaneous requests from L2` });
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
