import { buildApp } from './app.js';
import { loadConfig } from './config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = buildApp({
    browserManagerOptions: {
      idleTimeoutMs: config.browserIdleTimeoutMs,
    },
  });

  await app.listen({ host: config.host, port: config.port });

  const shutdown = async (): Promise<void> => {
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error: unknown) => {
  console.error('Failed to start render service', error);
  process.exit(1);
});
