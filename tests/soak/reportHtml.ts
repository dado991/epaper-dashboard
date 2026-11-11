import type { Analysis, LatencyStats, RunData } from './analyze.js';
import {
  configLines,
  FLEET_HEADER,
  fleetRows,
  PROFILE_HEADER,
  profileRows,
} from './reportCommon.js';

/**
 * Self-contained HTML report: inline CSS and SVG, no scripts, no network
 * access. Every dynamic string goes through `esc`.
 */
const esc = (s: unknown): string =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const f = (n: number, digits = 0): string => (Number.isFinite(n) ? n.toFixed(digits) : '-');
const secs = (ms: number): string => (Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '-');
const lat = (l: LatencyStats): string =>
  l.n === 0 ? '-' : `${f(l.p50)} / ${f(l.p95)} / ${f(l.p99)} / ${f(l.max)}`;
const mib = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(2);

const LABEL = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' } as const;

function table(header: string[], rows: string[][], raw = false): string {
  const cell = (c: string): string => (raw ? c : esc(c));
  return (
    `<div class="scroll"><table><thead><tr>${header.map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead>` +
    `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${cell(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
  );
}

const CSS = `
:root{--bg:#fff;--fg:#1c2330;--muted:#5b6575;--line:#d9dee7;--card:#f6f8fb;--ok:#1a7f37;--fail:#c62828;--warn:#b26a00;--skip:#6b7280;--cache:#9aa3b2;--rendered:#2e8b57;--skipped:#1f78b4;--fallback:#e08a00;--err:#c62828;--render:#7e57c2;--edit:#d81b60}
@media (prefers-color-scheme:dark){:root{--bg:#12161d;--fg:#e6eaf0;--muted:#9aa5b5;--line:#2b3340;--card:#1a212b;--ok:#4cc474;--fail:#ff6b6b;--warn:#f0b04a;--skip:#9aa3b2;--cache:#6d7787;--rendered:#4cc474;--skipped:#5fb0e8;--fallback:#f0b04a;--err:#ff6b6b;--render:#b39ddb;--edit:#ff6fa5}}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{margin:0 0 4px;font-size:24px}h2{margin:32px 0 8px;font-size:18px;border-bottom:1px solid var(--line);padding-bottom:4px}
p{margin:6px 0}.muted{color:var(--muted)}code{font:12px ui-monospace,Menlo,Consolas,monospace}
.verdict{display:inline-block;padding:2px 10px;border-radius:4px;font-weight:700;color:#fff}.verdict.pass{background:var(--ok)}.verdict.fail{background:var(--fail)}
.cards{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.card{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:8px 12px;min-width:110px}.card b{display:block;font-size:20px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;margin:8px 0;font-size:13px}th,td{border:1px solid var(--line);padding:4px 8px;text-align:left;vertical-align:top}th{background:var(--card)}
td.st{font-weight:700;white-space:nowrap}.st.pass{color:var(--ok)}.st.fail{color:var(--fail)}.st.warn{color:var(--warn)}.st.skip{color:var(--skip)}
.finding{border-left:4px solid var(--fail);background:var(--card);padding:8px 12px;margin:8px 0;border-radius:0 6px 6px 0}.finding.warn{border-color:var(--warn)}.finding b{display:block}
.heat td{text-align:center;padding:2px 6px;min-width:22px}.heat .h0{color:var(--muted)}.heat .h1{background:color-mix(in srgb,var(--render) 25%,transparent)}.heat .h2{background:color-mix(in srgb,var(--render) 50%,transparent)}.heat .h3{background:color-mix(in srgb,var(--render) 75%,transparent)}
svg{max-width:100%;height:auto}svg text{fill:var(--fg);font:11px system-ui,sans-serif}svg .axis{stroke:var(--line)}svg .lane{stroke:var(--line);stroke-dasharray:2 3}
.c-cache{fill:var(--cache)}.c-rendered{fill:var(--rendered)}.c-skipped{fill:var(--skipped)}.c-fallback{fill:var(--fallback)}.c-err{fill:var(--err)}.c-render{fill:var(--render)}.c-304{fill:none;stroke:var(--cache);stroke-width:1.5}
.edit{stroke:var(--edit);stroke-dasharray:4 3;stroke-width:1.5}.line{fill:none;stroke:var(--skipped);stroke-width:1.5}
.legend span{display:inline-block;margin-right:14px}.legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:4px;vertical-align:middle}
`;

const RENDER_MS = /\((\d+) ms\)/;

function timelineSvg(run: RunData): string {
  const devs = run.scenario.devices;
  const left = 44;
  const right = 16;
  const top = 28;
  const rowH = 30;
  const W = 1000;
  const plotW = W - left - right;
  const H = top + devs.length * rowH + 16;
  const total = Math.max(1, run.endedAt - run.startedAt);
  const x = (t: number): number =>
    left + Math.min(1, Math.max(0, (t - run.startedAt) / total)) * plotW;
  const rowY = (i: number): number => top + i * rowH;
  const row = new Map(devs.map((d, i) => [d.key, i]));
  const rowById = new Map(devs.map((d, i) => [d.id, i]));
  const out: string[] = [];
  out.push(
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Timeline of requests, renders and edits per device">`,
  );
  const stepMin = total > 20 * 60_000 ? 2 : 1;
  for (let m = 0; m * 60_000 <= total; m += stepMin) {
    const xx = left + (m * 60_000 * plotW) / total;
    out.push(`<line class="axis" x1="${xx}" y1="${top - 6}" x2="${xx}" y2="${H - 16}"/>`);
    out.push(`<text x="${xx}" y="${top - 12}" text-anchor="middle">${m}m</text>`);
  }
  devs.forEach((d, i) => {
    out.push(
      `<line class="lane" x1="${left}" y1="${rowY(i) + rowH}" x2="${W - right}" y2="${rowY(i) + rowH}"/>`,
    );
    out.push(`<text x="4" y="${rowY(i) + 14}">${esc(d.key)}</text>`);
  });
  // Render events (bar width is the render duration).
  for (const e of run.events) {
    if (!e.type.startsWith('dashboard-render') || e.deviceId === null) continue;
    const i = rowById.get(e.deviceId);
    if (i === undefined) continue;
    const dur = Number(RENDER_MS.exec(e.description)?.[1] ?? 0);
    const x1 = x(e.t - dur);
    const w = Math.max(2, x(e.t) - x1);
    const cls = e.type.endsWith('error') ? 'c-err' : 'c-render';
    out.push(
      `<rect class="${cls}" x="${x1}" y="${rowY(i) + 18}" width="${w}" height="7" rx="1"><title>${esc(
        `${e.type} ${dur} ms`,
      )}</title></rect>`,
    );
  }
  // Requests.
  for (const r of run.records) {
    const i = row.get(r.deviceKey);
    if (i === undefined || (r.kind !== 'poll' && r.kind !== 'burst')) continue;
    let cls = r.status === 304 ? 'c-304' : 'c-cache';
    if (r.status !== 200 && r.status !== 304) cls = 'c-err';
    else if (r.source === 'rendered') cls = 'c-rendered';
    else if (r.source === 'render-skipped') cls = 'c-skipped';
    else if (r.source === 'cache-fallback') cls = 'c-fallback';
    out.push(
      `<circle class="${cls}" cx="${x(r.t)}" cy="${rowY(i) + 8}" r="4"><title>${esc(
        `${r.deviceKey} +${secs(r.t - run.startedAt)}s HTTP ${r.status} ${r.source ?? ''} ${r.latencyMs} ms`,
      )}</title></circle>`,
    );
  }
  for (const m of run.marks) {
    const xx = x(m.t);
    out.push(`<line class="edit" x1="${xx}" y1="${top - 6}" x2="${xx}" y2="${H - 16}"/>`);
    out.push(`<text x="${xx + 3}" y="${H - 4}">${esc(m.what.slice(0, 40))}</text>`);
  }
  out.push('</svg>');
  const legend = [
    ['c-cache', 'served from cache (200)'],
    ['c-304', 'not modified (304)'],
    ['c-rendered', 'request triggered a full render'],
    ['c-skipped', 'request triggered a skipped check'],
    ['c-fallback', 'render failed, stale cache served'],
    ['c-err', 'error'],
    ['c-render', 'render in the backend (bar = duration)'],
  ]
    .map(
      ([c, t]) =>
        `<span><svg width="12" height="12" aria-hidden="true"><circle class="${c}" cx="6" cy="6" r="5"/></svg> ${esc(t)}</span>`,
    )
    .join('');
  return `${out.join('')}<p class="legend muted">${legend}<span>dashed line = edit or burst</span></p>`;
}

function lineChart(
  title: string,
  unit: string,
  pts: Array<[number, number]>,
  run: RunData,
): string {
  const W = 480;
  const H = 140;
  const l = 46;
  const r = 8;
  const t = 20;
  const b = 20;
  const total = Math.max(1, run.endedAt - run.startedAt);
  const max = Math.max(1, ...pts.map((p) => p[1])) * 1.1;
  const xs = (ts: number): number => l + ((ts - run.startedAt) / total) * (W - l - r);
  const ys = (v: number): number => t + (1 - v / max) * (H - t - b);
  const poly = pts.map(([ts, v]) => `${xs(ts).toFixed(1)},${ys(v).toFixed(1)}`).join(' ');
  return (
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">` +
    `<text x="${l}" y="12">${esc(title)}</text>` +
    `<line class="axis" x1="${l}" y1="${t}" x2="${l}" y2="${H - b}"/><line class="axis" x1="${l}" y1="${H - b}" x2="${W - r}" y2="${H - b}"/>` +
    `<text x="${l - 4}" y="${t + 4}" text-anchor="end">${f(max)}${esc(unit)}</text><text x="${l - 4}" y="${H - b}" text-anchor="end">0</text>` +
    `<text x="${W - r}" y="${H - 5}" text-anchor="end">${f(total / 60_000, 1)} min</text>` +
    (pts.length ? `<polyline class="line" points="${poly}"/>` : '') +
    `</svg>`
  );
}

export function renderHtml(run: RunData, a: Analysis, outDir: string): string {
  const counts = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const x of a.assertions) counts[x.status]++;
  const durMin = (run.endedAt - run.startedAt) / 60_000;
  const problems = a.assertions.filter((x) => x.status === 'fail' || x.status === 'warn');
  const body: string[] = [];

  body.push(`<h1>Render soak report</h1>`);
  body.push(
    `<p class="muted">Started ${esc(new Date(run.startedAt).toISOString())}, ran ${f(durMin, 1)} min, scheduler tick ${run.schedulerIntervalMs / 1000}s.</p>`,
  );
  body.push(
    `<p><span class="verdict ${counts.fail === 0 ? 'pass' : 'fail'}">${counts.fail === 0 ? 'PASS' : 'FAIL'}</span></p>`,
  );
  body.push(
    `<div class="cards">${(['pass', 'fail', 'warn', 'skip'] as const)
      .map((k) => `<div class="card"><b class="st ${k}">${counts[k]}</b>${LABEL[k]}</div>`)
      .join('')}` +
      `<div class="card"><b>${a.load.renderEventsTotal}</b>renders</div>` +
      `<div class="card"><b>${f(a.load.busyFraction * 100, 1)}%</b>render service busy</div>` +
      `<div class="card"><b>${a.load.maxConcurrent}</b>peak renders at once</div></div>`,
  );

  body.push(`<h2>Needs attention</h2>`);
  if (problems.length === 0) {
    body.push(`<p>Nothing failed and nothing was flagged.</p>`);
  } else {
    for (const p of problems) {
      body.push(
        `<div class="finding ${p.status}"><b>${LABEL[p.status]}: ${esc(p.title)}</b>${esc(p.detail)}</div>`,
      );
    }
  }

  body.push(`<h2>Timeline</h2>`);
  body.push(timelineSvg(run));

  const checksTable = (rows: typeof a.assertions): string =>
    table(
      ['Result', 'Check', 'Detail'],
      rows.map((x) => [
        `<span class="st ${x.status}">${LABEL[x.status]}</span>`,
        esc(x.title),
        esc(x.detail),
      ]),
      true,
    ).replace(/<td><span class="st/g, '<td class="st"><span class="st');
  const notes = a.assertions.filter((x) => x.status === 'fail' || x.status === 'warn');
  const rest = a.assertions.filter((x) => x.status === 'pass' || x.status === 'skip');
  body.push(`<h2>All checks</h2>`);
  if (notes.length > 0) body.push(checksTable(notes));
  body.push(
    `<details><summary>${rest.length} passed or skipped checks</summary>${checksTable(rest)}</details>`,
  );

  body.push(`<h2>Scenario</h2>`);
  body.push(
    `<p>${configLines(run, a)
      .map((l) => esc(l))
      .join('<br>')}</p>`,
  );
  body.push(table(FLEET_HEADER, fleetRows(run)));
  body.push(
    `<p class="muted">Devices marked * are chaotic: irregular request cadence plus a schedule that switches their dashboard to D during the run. Remote widgets: weather (Open-Meteo, Lucca) and a random picsum image. Dashboard refresh values under 15 min are written straight to the throwaway DB because the API refuses them.</p>`,
  );
  body.push(`<h2>By profile</h2>`);
  body.push(table(PROFILE_HEADER, profileRows(a)));

  body.push(`<h2>Per device</h2><p class="muted">Latencies: p50 / p95 / p99 / max in ms.</p>`);
  body.push(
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

  body.push(`<h2>Render load</h2>`);
  body.push(
    `<p class="muted">Render time is the whole render call, including any wait in the render service queue.</p>`,
  );
  body.push(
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
  body.push(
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
  body.push(
    `<p>Render service busy ${f(a.load.busyFraction * 100, 1)}% of the run, ${f(a.load.contendedFraction * 100, 1)}% with two or more renders in flight, peak ${a.load.maxConcurrent}. Overall render ms: ${esc(lat(a.load.durationMs))}.</p>`,
  );

  body.push(`<h2>Renders per minute</h2>`);
  const minutes = Math.max(0, ...Object.values(a.heatmap).map((r) => r.length));
  body.push(
    `<div class="scroll"><table class="heat"><thead><tr><th scope="col">Device</th>${Array.from({ length: minutes }, (_, i) => `<th scope="col">${i}</th>`).join('')}</tr></thead><tbody>` +
      Object.entries(a.heatmap)
        .map(
          ([k, row]) =>
            `<tr><th scope="row">${esc(k)}</th>${row.map((n) => `<td class="h${Math.min(3, n)}">${n}</td>`).join('')}</tr>`,
        )
        .join('') +
      `</tbody></table></div>`,
  );

  body.push(`<h2>Edits and propagation</h2>`);
  if (run.marks.length === 0) {
    body.push(`<p>No edits were made.</p>`);
  } else {
    body.push(
      table(
        ['At', 'Action'],
        run.marks.map((m) => [`+${secs(m.t - run.startedAt)}s`, m.what]),
      ),
    );
    body.push(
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
    body.push(
      `<p class="muted">Edits also make the backend regenerate widget and dashboard previews. That load reaches the render service but is not in the trace events.</p>`,
    );
  }

  body.push(`<h2>Resources</h2>`);
  body.push(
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
  for (const r of a.resources) {
    const pts = run.resources.filter((s) => s.container === r.container);
    body.push(
      `<div class="cards">${lineChart(
        `${r.container} CPU`,
        '%',
        pts.map((s) => [s.t, s.cpuPct]),
        run,
      )}${lineChart(
        `${r.container} memory`,
        ' MiB',
        pts.map((s) => [s.t, s.memMiB]),
        run,
      )}</div>`,
    );
  }
  body.push(
    `<p>SQLite: ${mib(a.db.startBytes)} MiB at the first sample, ${mib(a.db.endBytes)} MiB at the end, WAL peak ${mib(a.db.walMaxBytes)} MiB.</p>`,
  );

  body.push(
    `<h2>Remote widgets</h2><p class="muted">Not part of the pass/fail result: third-party outages show up here.</p>`,
  );
  body.push(
    table(
      ['Widget', 'Fetch OK', 'Fetch errors', 'First error'],
      a.remote.map((r) => [r.widget, String(r.ok), String(r.errors), r.sampleError ?? '']),
    ),
  );

  body.push(`<h2>Raw data</h2>`);
  body.push(
    `<p>In <code>${esc(outDir)}</code>: <code>report.json</code>, <code>plan.csv</code>, <code>requests.csv</code>, <code>events.csv</code> (all trace events), <code>cache-transitions.csv</code>, <code>resources.csv</code>, <code>state.json</code> (final DB state, secrets removed), <code>backend.log</code>, <code>render.log</code>.</p>`,
  );

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Render soak report</title><style>${CSS}</style></head><body><main>${body.join('\n')}</main></body></html>`;
}
