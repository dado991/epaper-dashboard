import pino from 'pino';
import type { Logger, LoggerOptions } from 'pino';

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

/**
 * Creates a child logger for a specific Fastify listener instance.
 * The returned logger includes the `listener` context field in all output.
 */
export function createListenerLogger(rootLogger: Logger, listener: string): Logger {
  return rootLogger.child({ listener });
}
