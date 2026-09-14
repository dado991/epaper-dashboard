import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { getOrCreateSessionSecret } from './db/sessionSecret.js';
import { createRootLogger, VALID_LOG_LEVELS, type LogLevel } from './logger.js';
import { DashboardRenderer, type RenderFetcher } from './modules/render/dashboardRenderer.js';
import { setEventRecorderLogger } from './modules/events/recorder.js';
import { EventPruneJob } from './modules/events/pruneJob.js';
import { DashboardScheduler } from './modules/scheduler/dashboardScheduler.js';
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
      throw new Error(
        `Render service returned ${response.status}: ${text.slice(0, 200)}`,
      );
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

  const { db } = createDb(config.dbPath);

  // Read or auto-generate the session signing secret. Persisted in the DB so
  // it survives container restarts without requiring an env var.
  const sessionSecret = getOrCreateSessionSecret(db);

  const renderServiceUrl = process.env.RENDER_SERVICE_URL ?? 'http://render:3000';
  const internalRenderBaseUrl = process.env.INTERNAL_RENDER_BASE_URL ?? `http://localhost:${config.internalPort}`;

  // Create the shared DashboardRenderer (Requirement 8.1)
  const rendererLogger = rootLogger.child({ module: 'dashboard-renderer' });
  const dashboardRenderer = new DashboardRenderer({
    db,
    internalRenderBaseUrl,
    fetcher: createHttpFetcher(renderServiceUrl),
    logger: rendererLogger,
  });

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

  const adminApp = buildApp({
    listener: 'admin',
    db,
    sessionSecret: sessionSecret,
    renderer: dashboardRenderer,
    internalRenderBaseUrl,
    renderServiceUrl,
    imageBaseUrl: config.imageBaseUrl,
    imagePort: config.imagePort,
    loggerInstance: adminLogger,
    disableAuth: config.disableAuth,
  });
  const imageApp = buildApp({
    listener: 'image',
    db,
    renderer: dashboardRenderer,
    internalRenderBaseUrl,
    loggerInstance: imageLogger,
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
    rootLogger.warn('Authentication is DISABLED via DISABLE_AUTH env var — do NOT use in production');
  }

  // Start the dashboard render scheduler (Requirements 9.4)
  const schedulerIntervalMs = Number(process.env.SCHEDULER_INTERVAL_MS) || 60_000;
  const schedulerLogger = rootLogger.child({ module: 'scheduler' });
  const scheduler = new DashboardScheduler({
    db,
    renderer: dashboardRenderer,
    intervalMs: schedulerIntervalMs,
    logger: schedulerLogger,
  });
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
