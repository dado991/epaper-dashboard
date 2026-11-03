import { expect } from 'vitest';
import { ADMIN_BASE } from './composeHarness.js';

/** Credentials shared by every integration file (they share one stack). */
export const ADMIN_USERNAME = 'admin';
export const ADMIN_PASSWORD = 'IntegrationTest123!';

/** Verify that a buffer starts with the PNG signature. */
export function expectPng(buf: Buffer): void {
  expect(buf.length).toBeGreaterThan(100);
  expect([...buf.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
}

/** Poll `condition` until it returns true or `maxWaitMs` elapses. */
export async function waitFor(
  condition: () => Promise<boolean>,
  { maxWaitMs = 30_000, intervalMs = 500, what = 'condition' } = {},
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor(${what}) timed out after ${maxWaitMs}ms`);
}

/**
 * A cookie-carrying admin API client. Each test file creates its own so the
 * session of one file (e.g. invalidated by a restore) never leaks into another.
 */
export class AdminClient {
  cookie = '';

  async fetch(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${ADMIN_BASE}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    this.saveCookie(res);
    return res;
  }

  /** `fetch` + assert status + parse JSON. */
  async json<T>(method: string, path: string, body: unknown, status: number): Promise<T> {
    const res = await this.fetch(method, path, body);
    const text = await res.text();
    expect(res.status, `${method} ${path} → ${text}`).toBe(status);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  saveCookie(res: Response): void {
    const setCookie = res.headers.get('set-cookie');
    const cookie = setCookie?.split(';')[0];
    if (cookie) this.cookie = cookie;
  }

  async login(): Promise<void> {
    this.cookie = '';
    const res = await this.fetch('POST', '/api/login', {
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
    });
    expect(res.status).toBe(200);
  }

  /**
   * Complete first-run setup if nobody has yet (files run serially in an
   * unspecified order against one shared stack), then log in.
   */
  async ensureAuthenticated(): Promise<void> {
    const res = await this.fetch('POST', '/api/setup', {
      username: ADMIN_USERNAME,
      password: ADMIN_PASSWORD,
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    });
    expect([201, 409]).toContain(res.status);
    await this.login();
  }

  /** Id of a seeded read-only built-in layout, e.g. 'single' or '2x1'. */
  async builtinLayoutId(builtinKey: string): Promise<number> {
    const layouts = await this.json<Array<{ id: number; builtinKey: string | null }>>(
      'GET',
      '/api/layouts',
      undefined,
      200,
    );
    const match = layouts.find((l) => l.builtinKey === builtinKey);
    expect(match, `seeded built-in layout "${builtinKey}"`).toBeDefined();
    return match!.id;
  }
}

/** Device image request; `etag` sends If-None-Match. */
export async function fetchImage(
  imageBase: string,
  deviceToken: string,
  etag?: string,
): Promise<Response> {
  return fetch(`${imageBase}/image?device_token=${encodeURIComponent(deviceToken)}`, {
    headers: etag ? { 'If-None-Match': etag } : {},
  });
}
