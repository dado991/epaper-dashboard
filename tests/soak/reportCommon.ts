import type { Analysis, LatencyStats, RunData } from './analyze.js';
import { DASHBOARD_SPECS } from './config.js';

const f = (n: number, digits = 0): string => (Number.isFinite(n) ? n.toFixed(digits) : '-');
const lat = (l: LatencyStats): string =>
  l.n === 0 ? '-' : `${f(l.p50)} / ${f(l.p95)} / ${f(l.p99)} / ${f(l.max)}`;

/** Lines describing how the run was configured and how to repeat it. */
export function configLines(run: RunData, a: Analysis): string[] {
  const c = run.config;
  const sch = a.schedule;
  return [
    `Seed ${c.seed}, ${c.devices} devices, ${(c.durationMs / 60_000).toFixed(1)} min, ` +
      `${c.herd ? 'herd start (all devices wake within 3 s)' : 'devices wake spread over the cold-start window'}, ` +
      `${c.align ? 'aligned to a quarter hour (schedule switch at a fixed offset)' : 'not aligned (schedule switch offset depends on the clock)'}.`,
    `Static request plan ${c.planHash}: ${c.plannedRequests} polls planned from the seed, ${sch.sent} sent, ${sch.late} started more than 2 s late (worst ${(sch.maxLateMs / 1000).toFixed(1)} s). The same hash means the same schedule of requests.`,
    `Repeat with: ${c.command || 'npm run soak'}`,
  ];
}

export const FLEET_HEADER = [
  'Device',
  'Mode',
  'Screen',
  'Resolution',
  'Color / conversion / format',
  'Floor',
  'Polls',
  'Dashboard',
  'Schedule',
  'Expected scheduler cadence',
];

export function fleetRows(run: RunData): string[][] {
  return run.scenario.devices.map((d) => {
    const p = d.profile;
    const refresh = DASHBOARD_SPECS[d.dashboardKey].refreshSeconds;
    const altRefresh = d.altKey ? DASHBOARD_SPECS[d.altKey].refreshSeconds : undefined;
    return [
      d.key,
      d.mode,
      p.screenType,
      `${p.width}x${p.height} ${p.orientation}`,
      `${p.colorModel} / ${p.conversionAlgorithm} / ${p.imageFormat}`,
      `${d.floorSeconds}s`,
      d.chaotic ? `irregular (mean ~${d.pollSeconds}s)` : `every ${d.pollSeconds}s`,
      `${d.dashboardKey} (${refresh}s)`,
      d.scheduleWindow ? `${d.altKey} ${d.scheduleWindow}` : '-',
      d.mode === 'scheduled'
        ? [
            `${d.dashboardKey}: ${Math.max(refresh, d.floorSeconds)}s`,
            ...(d.altKey && altRefresh !== undefined
              ? [`${d.altKey}: ${Math.max(altRefresh, d.floorSeconds)}s`]
              : []),
          ].join(', ')
        : 'on demand',
    ];
  });
}

export const PROFILE_HEADER = [
  'Profile',
  'Devices',
  'Requests',
  'Avg image size',
  'Render events',
  'Full renders',
  'Render ms p50 / p95 / p99 / max',
  'Images checked',
  'Images wrong',
  'Levels seen',
];

export function profileRows(a: Analysis): string[][] {
  return a.profiles.map((p) => [
    `${p.id} (${p.label})`,
    p.devices.join(' '),
    String(p.requests),
    Number.isFinite(p.avgImageBytes) ? `${(p.avgImageBytes / 1024).toFixed(1)} KiB` : '-',
    String(p.renderEvents),
    String(p.fullRenders),
    lat(p.renderMs),
    String(p.imagesChecked),
    String(p.imagesBad),
    p.levelsMax > 0
      ? p.levelsMin === p.levelsMax
        ? String(p.levelsMax)
        : `${p.levelsMin}-${p.levelsMax}`
      : '-',
  ]);
}
