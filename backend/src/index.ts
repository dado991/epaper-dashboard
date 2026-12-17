import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Session } from 'fastify';
import fastifySession from '@fastify/session';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { getOrCreateSessionSecret } from './db/sessionSecret.js';
import { createRootLogger, VALID_LOG_LEVELS, type LogLevel } from './logger.js';
import { DashboardRenderer, type RenderFetcher } from './modules/render/dashboardRenderer.js';
import { readAppVersion } from './modules/backup/exportService.js';
import { regenerateAllPreviews } from './modules/backup/regeneratePreviews.js';
import { RestoreGate } from './modules/backup/restoreGate.js';
import type { RestoreDeps } from './modules/backup/restoreJob.js';
import { readSchemaMarker } from './modules/backup/schemaMarker.js';
import { setEventRecorderLogger } from './modules/events/recorder.js';
import { EventPruneJob } from './modules/events/pruneJob.js';
import { DashboardScheduler } from './modules/scheduler/dashboardScheduler.js';
import { triggerPreviewRegenForWidget } from './modules/dashboards/service.js';
import { setWidgetFirstDataListener } from './modules/widgets/fetchService.js';
import { setImageDownloadLogger } from './modules/widgets/service.js';

/**
 * Creates the default HTTP fetcher that calls the render container's
 * POST /render endpoint. Uses native `fetch` (Node 18+).
 */
function createHttpFetcher(renderServiceUrl: string): RenderFetcher {
  return async (url: string, width: number, height: number): Promise<Buffer> => {
    const response = await fetch(`${renderServiceUrl}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, width, height }),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Render service returned ${response.status}: ${text.slice(0, 200)}`);
    }
    const arrayBuf = await response.arrayBuffer();
    return Buffer.from(arrayBuf);
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const rootLogger = createRootLogger({ level: config.logLevel });

  // Warn if LOG_LEVEL was set to an unrecognized value (Requirement 1.3)
  const rawLogLevel = process.env.LOG_LEVEL;
  if (rawLogLevel && !VALID_LOG_LEVELS.includes(rawLogLevel.toLowerCase() as LogLevel)) {
    rootLogger.warn(
      { invalidValue: rawLogLevel },
      'Invalid LOG_LEVEL "%s" ignored, falling back to "info"',
      rawLogLevel,
    );
  }

  // Apply pending migrations before serving any traffic (Requirement 12.1).
  // Idempotent: already-applied migrations are skipped via drizzle's journal.
  runMigrations(config.dbPath);

  const { db, sqlite } = createDb(config.dbPath);

  // Read or auto-generate the session signing secret. Persisted in the DB so
  // it survives container restarts without requiring an env var.
  const sessionSecret = getOrCreateSessionSecret(db);

  // Single process-wide Restore_Gate shared by the scheduler, image renderer,
  // admin write guard, and backup/restore routes (Req 9.1–9.3). One instance so
  // begin()/end() during a restore is observed everywhere at once.
  const restoreGate = new RestoreGate();

  // Directories on the persistent /data volume. `widgetImageDir` matches the
  // resolution used inside buildApp; `backupsDir` holds pre-restore safety
  // snapshots and is created on demand so a first restore never fails for a
  // missing directory (Req 8.x, 14.8).
  const widgetImageDir = path.resolve(process.env.WIDGET_IMAGE_DIR || './data/widget-images');
  const backupsDir = path.resolve(process.env.BACKUPS_DIR || './data/backups');
  mkdirSync(backupsDir, { recursive: true });

  // Resolve the version/schema markers once at startup; they are recorded in
  // the pre-restore safety snapshot's manifest and never change at runtime.
  const appVersion = await readAppVersion();
  const schemaMarker = await readSchemaMarker();

  // Backing map for the admin session store. Holding the Map here lets
  // `invalidateSessions` clear every server-side session after a successful
  // restore so existing admin cookies no longer authenticate (Req 11.1).
  const sessionStoreMap = new Map<string, Session>();
  const sessionStore = new fastifySession.MemoryStore(sessionStoreMap);

  const renderServiceUrl = process.env.RENDER_SERVICE_URL ?? 'http://render:3000';
  const internalRenderBaseUrl =
    process.env.INTERNAL_RENDER_BASE_URL ?? `http://localhost:${config.internalPort}`;

  // Create the shared DashboardRenderer (Requirement 8.1)
  const rendererLogger = rootLogger.child({ module: 'dashboard-renderer' });
  const dashboardRenderer = new DashboardRenderer({
    db,
    internalRenderBaseUrl,
    fetcher: createHttpFetcher(renderServiceUrl),
    logger: rendererLogger,
    restoreGate,
  });

  // Dashboard thumbnails are drawn from stored widget data and never fetch. When
  // a widget stores its first data, refresh the thumbnails that were showing the
  // "no data yet" placeholder (no revision bump, so device caches are untouched).
  setWidgetFirstDataListener((widgetId) =>
    triggerPreviewRegenForWidget(db, widgetId, dashboardRenderer),
  );
  // Create module child logger for image downloads (Requirement 4.1)
  const imageDownloadChildLogger = rootLogger.child({ module: 'image-download' });
  setImageDownloadLogger(imageDownloadChildLogger);

  // Wire the event-recorder logger so trace events mirror to a tagged child
  // logger `{ module: 'event-trace' }` (Requirement 6.2, 14.x)
  setEventRecorderLogger(rootLogger.child({ module: 'event-recorder' }));

  // Create per-listener child loggers (Requirement 3.1)
  const adminLogger = rootLogger.child({ listener: 'admin' });
  const imageLogger = rootLogger.child({ listener: 'image' });
  const internalLogger = rootLogger.child({ listener: 'internal' });

  // Construct the dashboard render scheduler BEFORE the apps so the restore
  // deps factory below can reference it for `resumeScheduler`. The scheduler is
  // only started (`.start()`) after the listeners are up (further down), so
  // startup ordering is unchanged. The shared gate is injected so a running
  // restore no-ops scheduled renders (Req 9.1).
  const schedulerIntervalMs = Number(process.env.SCHEDULER_INTERVAL_MS) || 60_000;
  const schedulerLogger = rootLogger.child({ module: 'scheduler' });
  const scheduler = new DashboardScheduler({
    db,
    renderer: dashboardRenderer,
    intervalMs: schedulerIntervalMs,
    logger: schedulerLogger,
    restoreGate,
  });

  // Factory assembling the full RestoreDeps for a restore. The admin listener
  // calls this lazily (per restore) when `POST /api/restore` fires, so every
  // dependency — the raw sqlite handle, dirs, version markers, and the
  // session/scheduler hooks — is captured here once and handed over on demand.
  const getRestoreDeps = (): RestoreDeps => ({
    sqlite,
    db,
    restoreGate,
    widgetImageDir,
    backupsDir,
    appVersion,
    schemaMarker,
    // Clear every server-side admin session so cookies issued before the
    // restore no longer authenticate (Req 11.1). We hold the backing Map for
    // the admin session store, so clearing it drops all sessions at once; the
    // auth hook then finds no session and rejects stale cookies with 401.
    invalidateSessions: () => {
      sessionStoreMap.clear();
    },
    // The gate already no-ops the scheduler's tick() while active and tick()
    // runs again automatically once the gate is lifted, so resuming only needs
    // to nudge an immediate tick rather than restart the timer. Kept void/safe
    // so a resume error can never mask the restore outcome.
    resumeScheduler: () => {
      void scheduler.tick();
    },
    // After the apply wipes `app_config`, re-seed a fresh session-signing
    // secret so the table is immediately consistent and the key never came from
    // a backup. The running process keeps using its in-memory secret (sessions
    // were just invalidated); the DB value takes effect on the next startup.
    regenerateSessionSecret: () => {
      getOrCreateSessionSecret(db);
    },
    // Repopulate the wiped preview caches so the Widgets/Dashboards lists show
    // thumbnails right after the restore. Best-effort and non-fatal (the
    // restore has already committed). Widget previews render on the Small
    // generic device via the render service; dashboard previews on the Large
    // generic device via the shared renderer.
    regeneratePreviews: async () => {
      await regenerateAllPreviews(db, {
        widgetPreviewOptions: {
          internalRenderBaseUrl,
          fetcher: createHttpFetcher(renderServiceUrl),
        },
        renderer: dashboardRenderer,
        logger: rendererLogger,
      });
    },
  });

  const adminApp = buildApp({
    listener: 'admin',
    db,
    sessionSecret: sessionSecret,
    sessionStore,
    renderer: dashboardRenderer,
    internalRenderBaseUrl,
    renderServiceUrl,
    imageBaseUrl: config.imageBaseUrl,
    imagePort: config.imagePort,
    loggerInstance: adminLogger,
    disableAuth: config.disableAuth,
    restoreGate,
    getRestoreDeps,
  });
  const imageApp = buildApp({
    listener: 'image',
    db,
    renderer: dashboardRenderer,
    internalRenderBaseUrl,
    loggerInstance: imageLogger,
    restoreGate,
  });
  const internalApp = buildApp({ listener: 'internal', db, loggerInstance: internalLogger });

  await Promise.all([
    adminApp.listen({ host: config.host, port: config.adminPort }),
    imageApp.listen({ host: config.host, port: config.imagePort }),
    internalApp.listen({ host: config.host, port: config.internalPort }),
  ]);

  rootLogger.info(
    { adminPort: config.adminPort, imagePort: config.imagePort, internalPort: config.internalPort },
    'Backend service started',
  );

  if (config.disableAuth) {
    rootLogger.warn(
      'Authentication is DISABLED via DISABLE_AUTH env var — do NOT use in production',
    );
  }

  // Start the dashboard render scheduler (Requirements 9.4). The scheduler was
  // constructed earlier (before the apps) so the restore deps factory could
  // reference it; it is started here, after the listeners are up.
  scheduler.start();

  // Start the periodic trace-event prune job (Requirement 8.3)
  const eventPruneLogger = rootLogger.child({ module: 'event-prune' });
  const eventPruneJob = new EventPruneJob({ db, logger: eventPruneLogger });
  eventPruneJob.start();

  const shutdown = async (): Promise<void> => {
    rootLogger.info('Graceful shutdown initiated');
    scheduler.stop();
    eventPruneJob.stop();
    await Promise.all([adminApp.close(), imageApp.close(), internalApp.close()]);
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error: unknown) => {
  // Root logger may not be available if main() failed before creating it.
  // Use a minimal pino instance for the crash message.
  const fallbackLogger = createRootLogger({ level: 'error' });
  fallbackLogger.error({ err: error }, 'Failed to start backend service');
  process.exit(1);
});
