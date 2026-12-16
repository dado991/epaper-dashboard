import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { createTestDb } from './db/testHelpers.js';
import { serializeRequest } from './logger.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

/** Builds an admin app whose log output is captured line by line as JSON. */
function setup(level: 'info' | 'debug'): {
  app: FastifyInstance;
  lines: Array<Record<string, unknown>>;
  cleanup: () => void;
} {
  const lines: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      for (const line of chunk.toString().split('\n')) {
        if (line.trim()) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      done();
    },
  });
  const loggerInstance = pino({ level, serializers: { req: serializeRequest } }, stream);
  const { db, cleanup } = createTestDb();
  const app = buildApp({
    listener: 'admin',
    db,
    sessionSecret: SESSION_SECRET,
    loggerInstance,
  });
  return { app, lines, cleanup };
}

describe('request logging', () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('writes nothing for requests at the default info level', async () => {
    const s = setup('info');
    cleanup = s.cleanup;
    await s.app.inject({ method: 'GET', url: '/api/me?device_token=SECRETVALUE' });
    expect(JSON.stringify(s.lines)).not.toContain('SECRETVALUE');
    expect(s.lines.filter((l) => l.msg === 'incoming request')).toHaveLength(0);
    expect(s.lines.filter((l) => l.msg === 'request completed')).toHaveLength(0);
  });

  it('writes one redacted line per request at debug level', async () => {
    const s = setup('debug');
    cleanup = s.cleanup;
    await s.app.inject({
      method: 'GET',
      url: '/api/me?device_token=SECRETVALUE&token=OTHERSECRET&w=800',
    });
    const requestLines = s.lines.filter((l) => l.msg === 'request');
    expect(requestLines).toHaveLength(1);
    expect(requestLines[0]).toMatchObject({
      method: 'GET',
      url: '/api/me?device_token=[redacted]&token=[redacted]&w=800',
      statusCode: 401,
    });
    expect(typeof requestLines[0]?.responseTimeMs).toBe('number');
    const all = JSON.stringify(s.lines);
    expect(all).not.toContain('SECRETVALUE');
    expect(all).not.toContain('OTHERSECRET');
    expect(s.lines.filter((l) => l.msg === 'incoming request')).toHaveLength(0);
    expect(s.lines.filter((l) => l.msg === 'request completed')).toHaveLength(0);
  });

  it('does not log health checks', async () => {
    const s = setup('debug');
    cleanup = s.cleanup;
    await s.app.inject({ method: 'GET', url: '/health' });
    expect(s.lines.filter((l) => l.msg === 'request')).toHaveLength(0);
  });
});
