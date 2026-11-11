import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Analysis, LatencyStats, RunData } from './analyze.js';
import {
  configLines,
  FLEET_HEADER,
  fleetRows,
  PROFILE_HEADER,
  profileRows,
} from './reportCommon.js';
import { renderHtml } from './reportHtml.js';

const BLOCKS = '▁▂▃▄▅▆▇█';

function spark(values: number[]): string {
  if (values.length === 0) return '';
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  return values.map((v) => BLOCKS[Math.min(7, Math.floor(((v - min) / span) * 8))]).join('');
}

const f = (n: number, digits = 0): string => (Number.isFinite(n) ? n.toFixed(digits) : '-');
const secs = (ms: number): string => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-');
const lat = (l: LatencyStats): string =>
  l.n === 0 ? '-' : `${f(l.p50)} / ${f(l.p95)} / ${f(l.p99)} / ${f(l.max)}`;
const mib = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2);
const ICON = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' } as const;

function table(header: string[], rows: string[][]): string {
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

/** Markdown report. Pure, so it is easy to eyeball and diff. */
export function renderMarkdown(run: RunData, a: Analysis, outDir: string): string {
  const out: string[] = [];
  const durMin = (run.endedAt - run.startedAt) / 60_000;
  const counts = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const x of a.assertions) counts[x.status]++;

  out.push(`# Render soak report`);
  out.push('');
  out.push(
    `Started ${new Date(run.startedAt).toISOString()}, ran ${durMin.toFixed(1)} min, scheduler tick ${run.schedulerIntervalMs / 1000}s.`,
  );
  out.push('');
  out.push(
    `**Result: ${counts.fail === 0 ? 'PASS' : 'FAIL'}** (${counts.pass} pass, ${counts.fail} fail, ${counts.warn} warn, ${counts.skip} skipped)`,
  );
  out.push('');

  out.push('## Scenario');
  out.push('');
  for (const line of configLines(run, a)) out.push(`${line}  `);
  out.push('');
  out.push(table(FLEET_HEADER, fleetRows(run)));
  out.push('');
  out.push(
    'Devices marked * are chaotic: irregular request cadence plus a schedule that switches their dashboard to D during the run. ' +
      'Remote widgets: weather (Open-Meteo, Lucca) and a random picsum image (changes on every fetch). ' +
      'Dashboard refresh values under 15 min are written directly to the throwaway DB because the API refuses them.',
  );
  out.push('');
  out.push('### By profile');
  out.push('');
  out.push(table(PROFILE_HEADER, profileRows(a)));
  out.push('');

  out.push('## Checks');
  out.push('');
  out.push(
    table(
      ['', 'Check', 'Detail'],
      a.assertions.map((x) => [ICON[x.status], x.title, x.detail.replace(/\|/g, '/')]),
    ),
  );
  out.push('');

  out.push('## Per device');
  out.push('');
  out.push('Latencies are p50 / p95 / p99 / max in ms.');
  out.push('');
  out.push(
    table(
      [
        'Device',
        'Mode',
        'Requests',
        '200',
        '304',
        'Errors',
        'First image (ms)',
        'Sources',
        'Latency (all)',
        'Latency (cache)',
        'Latency (render)',
      ],
      a.devices.map((d) => [
        d.key,
        d.mode,
        String(d.requests),
        String(d.s200),
        String(d.s304),
        String(d.errors),
        f(d.firstImageMs),
        Object.entries(d.bySource)
          .map(([k, v]) => `${k}:${v}`)
          .join(' '),
        lat(d.latencyAll),
        lat(d.latencyCache),
        lat(d.latencyRender),
      ]),
    ),
  );
  out.push('');

  out.push('## Render load');
  out.push('');
  out.push(
    'Render time is the whole `renderNow` call (widget refresh, snapshot, screenshot including any wait in the render service queue, conversion, persist).',
  );
  out.push('');
  out.push(
    table(
      [
        'Device',
        'Mode',
        'Render events',
        'Errors',
        'Full renders',
        'Skipped checks',
        'Render ms p50 / p95 / p99 / max',
        'Total render time',
      ],
      a.devices.map((d) => [
        d.key,
        d.mode,
        String(d.renderEvents),
        String(d.renderErrors),
        String(d.fullRenders),
        String(d.skippedChecks),
        lat(d.renderMs),
        `${secs(d.renderMsTotal)}s`,
      ]),
    ),
  );
  out.push('');
  out.push(
    table(
      ['Mode', 'Render events', 'Full renders', 'Skipped checks', 'Total render time'],
      Object.entries(a.load.byMode).map(([m, v]) => [
        m,
        String(v.events),
        String(v.full),
        String(v.checks),
        `${secs(v.msTotal)}s`,
      ]),
    ),
  );
  out.push('');
  out.push(
    `Render service: busy ${f(a.load.busyFraction * 100, 1)}% of the run, ` +
      `${f(a.load.contendedFraction * 100, 1)}% with two or more renders in flight (queued behind each other), ` +
      `peak ${a.load.maxConcurrent} at once. Overall render ms p50 / p95 / p99 / max: ${lat(a.load.durationMs)}.`,
  );
  out.push('');
  out.push(
    'Note: "full renders" and "skipped checks" come from sampling `render_cache` every 1.5s, so two checks inside one sample window count once.',
  );
  out.push('');

  out.push('## Render events per minute');
  out.push('');
  out.push('```');
  for (const [k, row] of Object.entries(a.heatmap)) {
    const mode = run.scenario.devices.find((d) => d.key === k)?.mode ?? '';
    out.push(
      `${k.padEnd(3)} ${mode.padEnd(9)} ${row.map((n) => (n > 9 ? '+' : String(n))).join('')}`,
    );
  }
  out.push('```');
  out.push('');

  out.push('## Edits and propagation');
  out.push('');
  if (run.marks.length === 0) {
    out.push('No edits were made.');
  } else {
    out.push(
      table(
        ['At', 'Action'],
        run.marks.map((m) => [`+${secs(m.t - run.startedAt)}s`, m.what]),
      ),
    );
    out.push('');
    out.push(
      table(
        ['Device', 'Mode', 'Edit', 'Seconds until the device was served the new image'],
        a.propagation.map((p) => [
          p.device,
          p.mode,
          p.mark,
          p.secondsToFreshImage === null ? 'not within the run' : p.secondsToFreshImage.toFixed(1),
        ]),
      ),
    );
    out.push('');
    out.push(
      'Each edit also makes the backend regenerate widget and dashboard previews. That load reaches the render service but is not covered by the trace events above.',
    );
  }
  out.push('');

  out.push('## Resources');
  out.push('');
  out.push(
    table(
      [
        'Container',
        'CPU avg %',
        'CPU p95 %',
        'CPU max %',
        'Mem first MiB',
        'Mem avg',
        'Mem max',
        'Mem last',
      ],
      a.resources.map((r) => [
        r.container,
        f(r.cpuAvg, 1),
        f(r.cpuP95, 1),
        f(r.cpuMax, 1),
        f(r.memFirst),
        f(r.memAvg),
        f(r.memMax),
        f(r.memLast),
      ]),
    ),
  );
  out.push('');
  out.push('```');
  for (const r of a.resources) {
    const short = r.container.replace(/^.*soak-/, '').padEnd(10);
    out.push(`${short} cpu ${spark(r.cpuSeries)}`);
    out.push(`${short} mem ${spark(r.memSeries)}`);
  }
  out.push('```');
  out.push('');
  out.push(
    `SQLite: ${mib(a.db.startBytes)} MiB at the first sample, ${mib(a.db.endBytes)} MiB at the end, WAL peak ${mib(a.db.walMaxBytes)} MiB.`,
  );
  out.push('');

  out.push('## Remote widgets (not part of the pass/fail result)');
  out.push('');
  out.push(
    table(
      ['Widget', 'Fetch OK', 'Fetch errors', 'First error'],
      a.remote.map((r) => [
        r.widget,
        String(r.ok),
        String(r.errors),
        (r.sampleError ?? '').replace(/\|/g, '/'),
      ]),
    ),
  );
  out.push('');
  out.push('Third-party outages show up here and are not counted against the render checks.');
  out.push('');

  out.push('## Files');
  out.push('');
  out.push(
    `Raw data in \`${outDir}\`: report.html, report.json, plan.csv, requests.csv, events.csv, cache-transitions.csv, resources.csv, state.json, backend.log, render.log.`,
  );
  out.push('');
  return out.join('\n');
}

const csv = (rows: Array<Array<string | number | null>>): string =>
  rows
    .map((r) => r.map((c) => (c === null ? '' : `"${String(c).replace(/"/g, '""')}"`)).join(','))
    .join('\n') + '\n';

export function writeArtifacts(outDir: string, run: RunData, a: Analysis, md: string): void {
  writeFileSync(path.join(outDir, 'report.md'), md);
  writeFileSync(
    path.join(outDir, 'report.json'),
    JSON.stringify(
      {
        startedAt: new Date(run.startedAt).toISOString(),
        endedAt: new Date(run.endedAt).toISOString(),
        schedulerIntervalMs: run.schedulerIntervalMs,
        analysis: a,
        marks: run.marks,
        burst: run.burst ?? null,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(outDir, 'requests.csv'),
    csv([
      [
        't_iso',
        'device',
        'kind',
        'planned_offset_ms',
        'status',
        'x_render_source',
        'latency_ms',
        'bytes',
        'etag',
        'image_check',
        'error',
      ],
      ...run.records.map((r) => [
        new Date(r.t).toISOString(),
        r.deviceKey,
        r.kind,
        r.plannedT !== undefined ? r.plannedT - run.startedAt : null,
        r.status,
        r.source,
        r.latencyMs,
        r.bytes,
        r.etag,
        r.image
          ? r.image.ok
            ? `ok: ${r.image.summary}`
            : `BAD: ${r.image.problems.join('; ')}`
          : null,
        r.error ?? null,
      ]),
    ]),
  );
  writeFileSync(path.join(outDir, 'report.html'), renderHtml(run, a, outDir));
  writeFileSync(
    path.join(outDir, 'plan.csv'),
    csv([
      ['device', 'offset_ms'],
      ...run.scenario.devices.flatMap((d) => d.plan.map((o) => [d.key, o])),
    ]),
  );
  writeFileSync(path.join(outDir, 'state.json'), JSON.stringify(run.state ?? {}, null, 2));
  writeFileSync(
    path.join(outDir, 'cache-transitions.csv'),
    csv([
      ['t_iso', 'dashboard_id', 'device_id', 'kind'],
      ...run.transitions.map((x) => [
        new Date(x.t).toISOString(),
        x.dashboardId,
        x.deviceId,
        x.kind,
      ]),
    ]),
  );
  writeFileSync(
    path.join(outDir, 'events.csv'),
    csv([
      ['t_iso', 'type', 'device_id', 'dashboard_id', 'widget_id', 'description'],
      ...run.events.map((e) => [
        new Date(e.t).toISOString(),
        e.type,
        e.deviceId,
        e.dashboardId,
        e.widgetId,
        e.description,
      ]),
    ]),
  );
  writeFileSync(
    path.join(outDir, 'resources.csv'),
    csv([
      ['t_iso', 'container', 'cpu_pct', 'mem_mib'],
      ...run.resources.map((r) => [new Date(r.t).toISOString(), r.container, r.cpuPct, r.memMiB]),
    ]),
  );
}
