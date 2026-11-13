import pino from 'pino';
import type { Logger } from 'pino';

export type { Logger } from 'pino';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export const VALID_LOG_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info', 'debug'];

export interface CreateLoggerOptions {
  level: LogLevel;
}

/**
 * Creates the application root logger with pino-pretty transport.
 * All child loggers inherit from this instance.
 */
export function createRootLogger(options: CreateLoggerOptions): Logger {
  return pino({
    level: options.level,
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:HH:MM:ss.l',
        ignore: 'pid,hostname',
      },
    },
  });
}
