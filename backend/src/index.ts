import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createRootLogger, VALID_LOG_LEVELS, type LogLevel } from './logger.js';
import { DashboardRenderer } from './modules/render/dashboardRenderer.js';
import { RenderQueue, createHttpFetcher } from './modules/render/renderQueue.js';
import { WidgetScheduler } from './modules/scheduler/widgetScheduler.js';
import { setImageDownloadLogger } from './modules/widgets/service.js';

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

  // Create the shared render queue used by both the scheduler and the image endpoint
  const renderServiceUrl = process.env.RENDER_SERVICE_URL ?? 'http://render:3000';
  const renderQueue = new RenderQueue({ fetcher: createHttpFetcher(renderServiceUrl) });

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

  // Create per-listener child loggers (Requirement 3.1)
  const adminLogger = rootLogger.child({ listener: 'admin' });
  const imageLogger = rootLogger.child({ listener: 'image' });
  const internalLogger = rootLogger.child({ listener: 'internal' });

  const adminApp = buildApp({
    listener: 'admin',
    db,
    sessionSecret: config.sessionSecret,
    renderQueue,
    renderer: dashboardRenderer,
    internalRenderBaseUrl,
    imageBaseUrl: config.imageBaseUrl,
    imagePort: config.imagePort,
    loggerInstance: adminLogger,
    disableAuth: config.disableAuth,
  });
  const imageApp = buildApp({
    listener: 'image',
    db,
    renderQueue,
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

  // Start the widget fetch scheduler (Requirements 4.1-4.5)
  const schedulerIntervalMs = Number(process.env.SCHEDULER_INTERVAL_MS) || 60_000;
  const schedulerLogger = rootLogger.child({ module: 'scheduler' });
  const scheduler = new WidgetScheduler({
    db,
    renderQueue,
    internalRenderBaseUrl,
    intervalMs: schedulerIntervalMs,
    staleFetchTimeoutMs: config.widgetFetchTimeoutMs,
    logger: schedulerLogger,
  });
  scheduler.start();

  const shutdown = async (): Promise<void> => {
    rootLogger.info('Graceful shutdown initiated');
    scheduler.stop();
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
