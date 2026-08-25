import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';

async function main(): Promise<void> {
  const config = loadConfig();

  // Apply pending migrations before serving any traffic (Requirement 12.1).
  // Idempotent: already-applied migrations are skipped via drizzle's journal.
  runMigrations(config.dbPath);

  const { db } = createDb(config.dbPath);

  const adminApp = buildApp({ listener: 'admin', db, sessionSecret: config.sessionSecret });
  const imageApp = buildApp({ listener: 'image' });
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
