import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { Api, sleep } from './api.js';
import { DASHBOARD_SPECS, DB_PATH, DEVICE_SPECS, LUCCA, PICSUM_URL } from './config.js';
import type { DashKey, DeviceRuntime } from './types.js';

export interface Scenario {
  dashboards: Record<DashKey, number>;
  /** Widgets the run edits mid-way to mark caches stale. */
  editable: { textA: number; textB: number };
  /** Remote widget ids, to attribute widget-fetch events. */
  remoteWidgets: { weather: number; picsum: number };
  devices: DeviceRuntime[];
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

/** Creates widgets, dashboards and the six devices through the admin API. */
export async function setupScenario(api: Api): Promise<Scenario> {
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

  // ── Dashboards ───────────────────────────────────────────────────────────
  const slots: Record<DashKey, number[]> = {
    DA: [textA, clock],
    DB: [weather, picsum, textB],
    DC: [clock],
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
        orientation: 'landscape',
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

  // ── Devices ──────────────────────────────────────────────────────────────
  // Created last, so the scheduled devices start with a genuinely cold cache.
  const devices: DeviceRuntime[] = [];
  for (const spec of DEVICE_SPECS) {
    const dashboardId = dashboards[spec.dashboardKey];
    const d = await api.json<{ id: number; deviceToken: string }>(
      'POST',
      '/api/devices',
      {
        name: `soak ${spec.key} (${spec.mode})`,
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'dither',
        renderMode: spec.mode,
        minRenderIntervalSeconds: spec.floorSeconds,
        defaultDashboardId: dashboardId,
      },
      [201],
    );
    devices.push({ ...spec, id: d.id, token: d.deviceToken, dashboardId });
  }

  return {
    dashboards,
    editable: { textA, textB },
    remoteWidgets: { weather, picsum },
    devices,
  };
}
