import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { RenderQueue, createHttpFetcher } from './modules/render/renderQueue.js';

async function main(): Promise<void> {
  const config = loadConfig();

  // Apply pending migrations before serving any traffic (Requirement 12.1).
  // Idempotent: already-applied migrations are skipped via drizzle's journal.
  runMigrations(config.dbPath);

  const { db } = createDb(config.dbPath);

  // Create the shared render queue used by both the scheduler and the image endpoint
  const renderServiceUrl = process.env.RENDER_SERVICE_URL ?? 'http://render:3000';
  const renderQueue = new RenderQueue({ fetcher: createHttpFetcher(renderServiceUrl) });

  const internalRenderBaseUrl = `http://localhost:${config.internalPort}`;

  const adminApp = buildApp({ listener: 'admin', db, sessionSecret: config.sessionSecret });
  const imageApp = buildApp({
    listener: 'image',
    db,
    renderQueue,
    internalRenderBaseUrl,
  });
  const internalApp = buildApp({ listener: 'internal', db });

  await Promise.all([
    adminApp.listen({ host: config.host, port: config.adminPort }),
    imageApp.listen({ host: config.host, port: config.imagePort }),
    internalApp.listen({ host: config.host, port: config.internalPort }),
  ]);

  const shutdown = async (): Promise<void> => {
    await Promise.all([adminApp.close(), imageApp.close(), internalApp.close()]);
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error: unknown) => {
  console.error('Failed to start backend service', error);
  process.exit(1);
});
