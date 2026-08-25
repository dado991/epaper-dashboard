import { buildApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();

  const adminApp = buildApp({ listener: 'admin' });
  const imageApp = buildApp({ listener: 'image' });

  await Promise.all([
    adminApp.listen({ host: config.host, port: config.adminPort }),
    imageApp.listen({ host: config.host, port: config.imagePort }),
  ]);

  const shutdown = async (): Promise<void> => {
    await Promise.all([adminApp.close(), imageApp.close()]);
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error: unknown) => {
  console.error('Failed to start backend service', error);
  process.exit(1);
});
