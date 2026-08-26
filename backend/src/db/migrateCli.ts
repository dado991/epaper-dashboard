import pino from 'pino';
import { loadConfig } from '../config.js';
import { runMigrations } from './migrate.js';

const logger = pino({
  level: 'info',
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'SYS:HH:MM:ss.l',
      ignore: 'pid,hostname',
    },
  },
});

const config = loadConfig();
logger.info({ dbPath: config.dbPath }, 'Applying migrations');
runMigrations(config.dbPath);
logger.info('Migrations applied');
