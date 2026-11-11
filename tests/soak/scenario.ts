import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { Api, sleep } from './api.js';
import { DASHBOARD_SPECS, DB_PATH, LUCCA, PICSUM_URL } from './config.js';
import { planRequests } from './fleet.js';
import type { DashKey, DeviceRuntime, DeviceSpec, ScheduleSwitch } from './types.js';

/** The timezone set during setup; schedule windows are interpreted in it. */
const APP_TIMEZONE = 'Europe/Rome';
const QUARTER_MS = 15 * 60_000;

/** "HH:MM" of an instant in the app timezone. */
function localHHMM(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: APP_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  let h = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
  if (h === '24') h = '00';
  return `${h}:${m}`;
}

/** Widgets and dashboards, created before the fleet. */
export interface Prepared {
  dashboards: Record<DashKey, number>;
  /** Widgets the run edits mid-way to mark caches stale. */
  editable: { textA: number; textB: number };
  /** Remote widget ids, to attribute widget-fetch events. */
  remoteWidgets: { weather: number; picsum: number };
}

export interface Scenario extends Prepared {
  devices: DeviceRuntime[];
  /** Seed the fleet was generated from. */
  seed: number;
}

/** Wall-clock quarter hour (epoch ms) at or after `ms`. */
export function nextQuarterHour(ms: number): number {
  return Math.ceil(ms / QUARTER_MS) * QUARTER_MS;
}

interface Created {
  id: number;
}

async function createWidget(
  api: Api,
  name: string,
  type: string,
  config: Record<string, unknown>,
  minFetchIntervalMinutes?: number,
): Promise<number> {
  const w = await api.json<Created>(
    'POST',
    '/api/widgets',
    {
      name: `soak: ${name}`,
      type,
      config,
      ...(minFetchIntervalMinutes !== undefined && { minFetchIntervalMinutes }),
    },
    [201],
  );
  return w.id;
}

/** Creates the widgets and dashboards and waits for their previews to settle. */
export async function prepareScenario(api: Api): Promise<Prepared> {
  // First-run setup (sets the timezone used by schedule resolution and widgets).
  const setup = await api.raw('POST', '/api/setup', {
    username: 'soak',
    // Random per run: the stack is throwaway, and nothing secret-looking is committed.
    password: `Soak-${randomBytes(12).toString('hex')}`,
    timezone: 'Europe/Rome',
    unitSystem: 'metric',
  });
  if (![201, 409].includes(setup.status)) {
    throw new Error(`POST /api/setup -> HTTP ${setup.status}`);
  }

  const layouts = await api.json<Array<{ id: number; builtinKey: string | null }>>(
    'GET',
    '/api/layouts',
  );
  const layoutId = (key: string): number => {
    const l = layouts.find((x) => x.builtinKey === key);
    if (!l) throw new Error(`built-in layout "${key}" not found`);
    return l.id;
  };

  // ── Widgets ──────────────────────────────────────────────────────────────
  const textA = await createWidget(api, 'A label', 'static_text', { text: 'Soak dashboard A v0' });
  const clock = await createWidget(api, 'clock', 'datetime', {
    formatPattern: 'dddd D MMMM HH:mm',
  });
  const textB = await createWidget(api, 'B label', 'static_text', { text: 'Soak dashboard B v0' });
  const weather = await createWidget(
    api,
    'weather Lucca',
    'weather',
    {
      provider: 'openmeteo',
      lat: LUCCA.lat,
      lon: LUCCA.lon,
      userAgent: 'epaper-dashboard-soak/1.0',
      forecastRange: 'none',
      showLocationName: true,
      locationName: LUCCA.name,
    },
    5,
  );
  const picsum = await createWidget(
    api,
    'picsum image',
    'static_image',
    { imageSourceMode: 'url', sourceUrl: PICSUM_URL },
    // Long enough that most re-checks of dashboard B find nothing new (skip
    // path), short enough that a 15 min run sees the image change.
    10,
  );
  const textO = await createWidget(api, 'orphan label', 'static_text', { text: 'Never rendered' });
  const textD1 = await createWidget(api, 'D label 1', 'static_text', { text: 'Schedule window' });
  const textD2 = await createWidget(api, 'D label 2', 'static_text', { text: 'Alternative' });

  // ── Dashboards ───────────────────────────────────────────────────────────
  const slots: Record<DashKey, number[]> = {
    DA: [textA, clock],
    DB: [weather, picsum, textB],
    DC: [clock],
    DD: [textD1, textD2],
    DO: [textO],
  };
  const dashboards = {} as Record<DashKey, number>;
  for (const key of Object.keys(DASHBOARD_SPECS) as DashKey[]) {
    const spec = DASHBOARD_SPECS[key];
    const d = await api.json<Created>(
      'POST',
      '/api/dashboards',
      {
        name: `soak: ${spec.name}`,
        layoutId: layoutId(spec.layout),
        // Compatible with every device orientation and resolution.
        orientation: 'both',
        // The API minimum; shorter values are applied below.
        refreshIntervalMinutes: 15,
      },
      [201],
    );
    dashboards[key] = d.id;
    for (const [slot, widgetId] of slots[key].entries()) {
      await api.json('PUT', `/api/dashboards/${d.id}/widgets/${slot}`, { widgetId }, [200, 204]);
    }
  }

  // The API refuses refresh intervals under 15 min. Write the shorter ones
  // straight into the throwaway DB; the scheduler re-reads dashboards each tick.
  const db = new Database(DB_PATH);
  db.pragma('busy_timeout = 5000');
  const upd = db.prepare('UPDATE dashboards SET refresh_interval_seconds = ? WHERE id = ?');
  for (const key of Object.keys(DASHBOARD_SPECS) as DashKey[]) {
    upd.run(DASHBOARD_SPECS[key].refreshSeconds, dashboards[key]);
  }
  db.close();

  // Let the fire-and-forget widget/dashboard preview renders finish, so the
  // timed run does not start with the render service already busy.
  const deadline = Date.now() + 180_000;
  for (const key of Object.keys(dashboards) as DashKey[]) {
    while (Date.now() < deadline) {
      const d = await api.json<{ previewGeneratedAt: string | null }>(
        'GET',
        `/api/dashboards/${dashboards[key]}`,
      );
      if (d.previewGeneratedAt) break;
      await sleep(1_000);
    }
  }
  await sleep(3_000);

  return { dashboards, editable: { textA, textB }, remoteWidgets: { weather, picsum } };
}

/**
 * Creates the devices and the chaotic devices' schedules.
 *
 * Every device is created in lazy mode, whatever its real mode, so the scheduler
 * cannot pre-warm anything before the run starts; {@link activateFleet} then
 * switches the scheduled ones at the exact start. `boundary` is the wall-clock
 * quarter hour at which the schedules switch dashboard and `runStart` is the
 * planned start of the timed phase.
 */
export async function createFleet(
  api: Api,
  prepared: Prepared,
  specs: DeviceSpec[],
  seed: number,
  boundary: number,
  runStart: number,
  durationMs: number,
): Promise<Scenario> {
  const { dashboards } = prepared;
  const devices: DeviceRuntime[] = [];
  for (const spec of specs) {
    const dashboardId = dashboards[spec.dashboardKey];
    const p = spec.profile;
    const d = await api.json<{ id: number; deviceToken: string }>(
      'POST',
      '/api/devices',
      {
        name: `soak ${spec.key} (${spec.mode}, ${p.id})`,
        resolutionWidth: p.width,
        resolutionHeight: p.height,
        orientation: p.orientation,
        screenType: p.screenType,
        colorModel: p.colorModel,
        conversionAlgorithm: p.conversionAlgorithm,
        imageFormat: p.imageFormat,
        ...(p.conversionThreshold !== undefined && { conversionThreshold: p.conversionThreshold }),
        ...(p.jpegQuality !== undefined && { jpegQuality: p.jpegQuality }),
        renderMode: 'lazy',
        minRenderIntervalSeconds: spec.floorSeconds,
        defaultDashboardId: dashboardId,
      },
      [201],
    );
    devices.push({
      ...spec,
      id: d.id,
      token: d.deviceToken,
      dashboardId,
      initialKey: spec.dashboardKey,
      switches: [],
      plan: planRequests(spec, durationMs),
    });
  }

  // Schedules for the chaotic devices. The API takes time-of-day windows on
  // 15-minute boundaries. 'enter' shows the alternative dashboard from the
  // boundary for 15 min; 'leave' shows it until the boundary.
  for (const dev of devices.filter((x) => x.chaotic)) {
    const start = dev.schedulePattern === 'leave' ? boundary - QUARTER_MS : boundary;
    const end = start + QUARTER_MS;
    const startTime = localHHMM(start);
    // A window that ends at local midnight is written as 24:00.
    const endTime = localHHMM(end) === '00:00' ? '24:00' : localHHMM(end);
    await api.json(
      'POST',
      `/api/devices/${dev.id}/pages/0/schedules`,
      { dashboardId: dashboards.DD, startTime, endTime },
      [201],
    );
    dev.altKey = 'DD';
    dev.altDashboardId = dashboards.DD;
    dev.scheduleWindow = `${startTime}-${endTime} (${APP_TIMEZONE})`;
    const switches: ScheduleSwitch[] = [];
    if (start > runStart) switches.push({ t: start, toKey: 'DD' });
    if (end > runStart) switches.push({ t: end, toKey: dev.dashboardKey });
    dev.switches = switches;
    dev.initialKey = start <= runStart && runStart < end ? 'DD' : dev.dashboardKey;
  }

  return { ...prepared, devices, seed };
}

/** Switches the scheduled devices to their real mode: the start of the run. */
export async function activateFleet(api: Api, devices: DeviceRuntime[]): Promise<void> {
  for (const dev of devices.filter((x) => x.mode === 'scheduled')) {
    await api.json('PATCH', `/api/devices/${dev.id}`, { renderMode: 'scheduled' }, [200]);
  }
}
