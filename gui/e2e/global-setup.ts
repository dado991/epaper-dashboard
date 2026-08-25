import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Global setup for Playwright E2E tests.
 * Removes the test database so each test run starts fresh.
 */
export default function globalSetup() {
  const dbPath = path.resolve(__dirname, '.test-db.sqlite');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.unlinkSync(dbPath + suffix);
    } catch {
      // File doesn't exist, that's fine
    }
  }
}
