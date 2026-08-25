import { loadConfig } from '../config.js';
import { runMigrations } from './migrate.js';

const config = loadConfig();
console.log(`Applying migrations to ${config.dbPath} ...`);
runMigrations(config.dbPath);
console.log('Migrations applied.');
