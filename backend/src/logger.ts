import { LogController } from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import pino from 'pino';
import type { Logger } from 'pino';

export type { Logger } from 'pino';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

export const VALID_LOG_LEVELS: readonly LogLevel[] = ['error', 'warn', 'info', 'debug'];

export interface CreateLoggerOptions {
  level: LogLevel;
}

/**
 * Query-string parameters whose values must never reach the logs: device
 * tokens, widget API keys and tokens, the serialized widget config that the
 * internal render-target URL carries (it can contain any of those secrets), and
 * `url` (the image-URL check takes a user URL that may embed a key or token).
 * Matched case-insensitively.
 */
const SENSITIVE_QUERY_PARAMS = new Set(['device_token', 'apikey', 'token', 'config', 'url']);

const REDACTED = '[redacted]';

/**
 * Returns `url` with the value of every sensitive query parameter replaced by
 * `[redacted]`. The parameter names stay visible so logs remain useful for
 * troubleshooting. Anything without a query string is returned unchanged.
 */
export function redactUrl(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return url;
  const hashStart = url.indexOf('#', queryStart);
  const queryEnd = hashStart === -1 ? url.length : hashStart;
  const redactedQuery = url
    .slice(queryStart + 1, queryEnd)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        // keep the raw name when it is not valid percent-encoding
      }
      return SENSITIVE_QUERY_PARAMS.has(name.toLowerCase())
        ? `${pair.slice(0, eq)}=${REDACTED}`
        : pair;
    })
    .join('&');
  return `${url.slice(0, queryStart + 1)}${redactedQuery}${url.slice(queryEnd)}`;
}

/** Minimal shape of the request object pino hands to the `req` serializer. */
interface SerializableRequest {
  method?: string;
  url?: string;
  host?: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
  remoteAddress?: string;
  remotePort?: number;
  headers?: { host?: string };
}

/**
 * `req` serializer used for every request object that is logged (for example
 * when Fastify logs an error together with the request). Keeps the fields the
 * default Fastify serializer prints, with sensitive query values redacted.
 */
export function serializeRequest(req: SerializableRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: typeof req.url === 'string' ? redactUrl(req.url) : req.url,
    host: req.host ?? req.hostname ?? req.headers?.host,
    remoteAddress: req.remoteAddress ?? req.ip,
    remotePort: req.remotePort ?? req.socket?.remotePort,
  };
}

/**
 * Replaces Fastify's per-request log lines. Fastify prints "incoming request"
 * and "request completed" at info level with the full URL, which leaks query
 * string secrets and accounts for most of the log volume. This controller:
 * - drops the "incoming request" line;
 * - writes one `request` line per response at debug level (so the default
 *   `info` level stays quiet), with sensitive query values redacted;
 * - skips `/health` (the container healthcheck calls it every few seconds);
 * - logs a request that ends in an error at error level.
 */
export class RequestLogController extends LogController {
  override incomingRequest(): void {
    // intentionally empty
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ): void {
    const fields = {
      method: request.method,
      url: redactUrl(request.url),
      statusCode: reply.statusCode,
      responseTimeMs: Math.round(reply.elapsedTime),
    };
    if (error) {
      reply.log.error({ ...fields, err: error }, 'request errored');
      return;
    }
    if (request.url.startsWith('/health')) return;
    reply.log.debug(fields, 'request');
  }
}

/**
 * Creates the application root logger with pino-pretty transport.
 * All child loggers inherit from this instance.
 */
export function createRootLogger(options: CreateLoggerOptions): Logger {
  return pino({
    level: options.level,
    serializers: { req: serializeRequest },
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
