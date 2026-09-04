import type { FastifyInstance } from 'fastify';
import fc from 'fast-check';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import type { DbClient } from '../../db/client.js';
import { createTestDb } from '../../db/testHelpers.js';
import { registerSettingsRoutes } from './routes.js';

// ---------------------------------------------------------------------------
// Route-level tests for PATCH /api/credentials (Feature: global-config-page).
//
// These exercise the endpoint through the full admin listener built by
// `buildApp({ listener: 'admin' })`, so the `requireAuth` hook that protects
// the route is in play. The setup -> login flow (mirroring the existing
// settings route tests) yields an authenticated session cookie used for the
// authorized cases; DB state is inspected directly via
// `db.query.settings.findFirst()`.
// ---------------------------------------------------------------------------

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';
const NUM_RUNS = 100;
const TEST_TIMEOUT_MS = 300_000;

const INITIAL_USERNAME = 'admin';
const INITIAL_PASSWORD = 'super-secret-password';

interface Harness {
  app: FastifyInstance;
  db: DbClient;
  cleanup: () => void;
}

function setupApp(): Harness {
  const { db, cleanup } = createTestDb();
  const app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET });
  return { app, db, cleanup };
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!header) {
    throw new Error('Expected a Set-Cookie header on the response');
  }
  // Only the `name=value` pair is needed for subsequent requests.
  return header.split(';')[0] ?? header;
}

/**
 * Runs first-run setup with the initial admin credentials. Returns after the
 * single settings row exists.
 */
async function completeSetup(app: FastifyInstance): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: {
      username: INITIAL_USERNAME,
      password: INITIAL_PASSWORD,
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`Setup failed with status ${res.statusCode}: ${res.body}`);
  }
}

/**
 * Logs in with the given credentials and returns the authenticated session
 * cookie (`name=value` pair).
 */
async function login(
  app: FastifyInstance,
  username = INITIAL_USERNAME,
  password = INITIAL_PASSWORD,
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { username, password },
  });
  if (res.statusCode !== 200) {
    throw new Error(`Login failed with status ${res.statusCode}: ${res.body}`);
  }
  return extractSessionCookie(res.headers['set-cookie']);
}

/** Reads the current stored credential columns for assertions. */
async function readStoredCredentials(
  db: DbClient,
): Promise<{ adminUsername: string; adminPasswordHash: string }> {
  const row = await db.query.settings.findFirst();
  if (!row) {
    throw new Error('Expected a settings row to exist');
  }
  return { adminUsername: row.adminUsername, adminPasswordHash: row.adminPasswordHash };
}

/**
 * Recursively collects every string value found anywhere in a JSON-parsed
 * response body, so a leaked hash can be detected no matter how it is nested.
 */
function collectStrings(value: unknown, acc: string[] = []): string[] {
  if (typeof value === 'string') {
    acc.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, acc);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value)) {
      collectStrings(v, acc);
    }
  }
  return acc;
}

// ---------------------------------------------------------------------------
// Task 3.2 — Property 4: No write on rejection
// ---------------------------------------------------------------------------
describe('Feature: global-config-page, Property 4: No write on rejection', () => {
  let cleanup: (() => void) | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  /**
   * **Validates: Requirements 5.5, 6.4, 8.3**
   *
   * Route-level via `app.inject` with an authenticated session. For any invalid
   * input (empty/whitespace username, password shorter than 8, mismatched
   * `passwordConfirm`, or an empty update) the response is 400 and the stored
   * `adminUsername`/`adminPasswordHash` are unchanged.
   */
  it(
    'rejects invalid credential updates with 400 and never mutates stored credentials',
    async () => {
      const created = setupApp();
      app = created.app;
      cleanup = created.cleanup;
      const { db } = created;

      await completeSetup(app);
      const cookie = await login(app);

      // Snapshot the stored credentials once; no rejected request may change them.
      const before = await readStoredCredentials(db);

      // Feature: global-config-page, Property 4
      // Each iteration produces an invalid payload of one of the four kinds.
      const emptyUsernameArb = fc
        .stringMatching(/^\s*$/)
        .map((username) => ({ username }));
      const shortPasswordArb = fc
        .string({ maxLength: 7 })
        .map((password) => ({ password }));
      const mismatchedConfirmArb = fc
        .tuple(fc.string({ minLength: 8 }), fc.string({ minLength: 8 }))
        .filter(([password, confirm]) => password !== confirm)
        .map(([password, passwordConfirm]) => ({ password, passwordConfirm }));
      const emptyUpdateArb = fc.constant({});

      const invalidPayloadArb: fc.Arbitrary<Record<string, unknown>> = fc.oneof(
        emptyUsernameArb,
        shortPasswordArb,
        mismatchedConfirmArb,
        emptyUpdateArb,
      );

      await fc.assert(
        fc.asyncProperty(invalidPayloadArb, async (payload) => {
          const response = await app!.inject({
            method: 'PATCH',
            url: '/api/credentials',
            headers: { cookie },
            payload,
          });

          expect(response.statusCode).toBe(400);
          expect(response.json()).toHaveProperty('error');

          const after = await readStoredCredentials(db);
          expect(after.adminUsername).toBe(before.adminUsername);
          expect(after.adminPasswordHash).toBe(before.adminPasswordHash);
        }),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Task 3.3 — Property 5: Hash never escapes
// ---------------------------------------------------------------------------
describe('Feature: global-config-page, Property 5: Hash never escapes', () => {
  let cleanup: (() => void) | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  /**
   * **Validates: Requirements 7.3**
   *
   * For any credentials request (valid or invalid), the response body contains
   * no field equal to the stored `adminPasswordHash` and no argon2 hash string.
   */
  it(
    'never returns the stored password hash in any response',
    async () => {
      const created = setupApp();
      app = created.app;
      cleanup = created.cleanup;
      const { db } = created;

      await completeSetup(app);
      const cookie = await login(app);

      // A mix of valid and invalid payloads so both the success and error
      // response shapes are covered.
      // Feature: global-config-page, Property 5
      const validUsernameArb = fc
        .string({ minLength: 1 })
        .filter((s) => s.trim().length > 0)
        .map((username) => ({ username }));
      const validPasswordArb = fc
        .string({ minLength: 8 })
        .map((password) => ({ password }));
      const invalidArb = fc.oneof(
        fc.constant({}),
        fc.string({ maxLength: 7 }).map((password) => ({ password })),
      );
      const payloadArb = fc.oneof(validUsernameArb, validPasswordArb, invalidArb);

      await fc.assert(
        fc.asyncProperty(payloadArb, async (payload) => {
          const response = await app!.inject({
            method: 'PATCH',
            url: '/api/credentials',
            headers: { cookie },
            payload,
          });

          // Read the hash that is stored *after* the request (a valid password
          // change replaces it), so we check against the freshest secret.
          const { adminPasswordHash } = await readStoredCredentials(db);

          const rawBody = response.body;
          // The full serialized body must not contain the stored hash verbatim.
          expect(rawBody.includes(adminPasswordHash)).toBe(false);
          // No field value in the parsed body equals the stored hash, and no
          // value looks like an argon2 hash.
          const parsed = rawBody.length > 0 ? JSON.parse(rawBody) : {};
          const strings = collectStrings(parsed);
          for (const s of strings) {
            expect(s).not.toBe(adminPasswordHash);
            expect(s.startsWith('$argon2')).toBe(false);
          }
        }),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Task 3.4 — Property 6: Session authorization
// ---------------------------------------------------------------------------
describe('Feature: global-config-page, Property 6: Session authorization', () => {
  let cleanup: (() => void) | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  /**
   * **Validates: Requirements 7.1**
   *
   * For any request to `PATCH /api/credentials` without an authenticated
   * session, the response is 401 and no credential write occurs.
   */
  it(
    'rejects unauthenticated credential requests with 401 and performs no write',
    async () => {
      const created = setupApp();
      app = created.app;
      cleanup = created.cleanup;
      const { db } = created;

      await completeSetup(app);

      const before = await readStoredCredentials(db);

      // Feature: global-config-page, Property 6
      // Payloads that would otherwise be valid, plus optionally a bogus cookie,
      // so authorization is the only thing standing between the request and a
      // write. Even well-formed payloads must be rejected without a session.
      const usernameArb = fc
        .string({ minLength: 1 })
        .filter((s) => s.trim().length > 0);
      const passwordArb = fc.string({ minLength: 8 });
      const payloadArb = fc.oneof(
        usernameArb.map((username) => ({ username })),
        passwordArb.map((password) => ({ password })),
        fc.tuple(usernameArb, passwordArb).map(([username, password]) => ({
          username,
          password,
        })),
      );
      // Either send no cookie at all, or a clearly non-authenticating one.
      const cookieArb = fc.option(
        fc.constant('session=not-a-valid-session-value'),
        { nil: undefined },
      );

      await fc.assert(
        fc.asyncProperty(payloadArb, cookieArb, async (payload, cookie) => {
          const response = await app!.inject({
            method: 'PATCH',
            url: '/api/credentials',
            ...(cookie ? { headers: { cookie } } : {}),
            payload,
          });

          expect(response.statusCode).toBe(401);

          const after = await readStoredCredentials(db);
          expect(after.adminUsername).toBe(before.adminUsername);
          expect(after.adminPasswordHash).toBe(before.adminPasswordHash);
        }),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Task 3.5 — Property 7: Session continuity
// ---------------------------------------------------------------------------
describe('Feature: global-config-page, Property 7: Session continuity', () => {
  let cleanup: (() => void) | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  /**
   * **Validates: Requirements 5.4, 6.6**
   *
   * For any successful credential change, the session remains authenticated;
   * after a username change `GET /api/me` reports the new username. Each
   * iteration starts from a freshly set-up app so state does not leak between
   * runs.
   */
  it(
    'keeps the session authenticated after a change and reflects a new username on GET /api/me',
    async () => {
      // Feature: global-config-page, Property 7
      const usernameArb = fc
        .string({ minLength: 1, maxLength: 40 })
        // Non-empty after trimming; the route stores the trimmed value.
        .filter((s) => s.trim().length > 0);
      const passwordArb = fc.string({ minLength: 8, maxLength: 64 });
      // Choose which kind of successful change to perform this iteration.
      const changeArb = fc.oneof(
        usernameArb.map((username) => ({ kind: 'username' as const, username })),
        passwordArb.map((password) => ({ kind: 'password' as const, password })),
        fc
          .tuple(usernameArb, passwordArb)
          .map(([username, password]) => ({ kind: 'both' as const, username, password })),
      );

      await fc.assert(
        fc.asyncProperty(changeArb, async (change) => {
          const created = setupApp();
          try {
            await completeSetup(created.app);
            const cookie = await login(created.app);

            const payload: Record<string, string> = {};
            if (change.kind === 'username' || change.kind === 'both') {
              payload.username = change.username;
            }
            if (change.kind === 'password' || change.kind === 'both') {
              payload.password = change.password;
            }

            const response = await created.app.inject({
              method: 'PATCH',
              url: '/api/credentials',
              headers: { cookie },
              payload,
            });
            expect(response.statusCode).toBe(200);

            // The session must remain authenticated; use the same cookie.
            const me = await created.app.inject({
              method: 'GET',
              url: '/api/me',
              headers: { cookie },
            });
            expect(me.statusCode).toBe(200);

            if (change.kind === 'username' || change.kind === 'both') {
              // GET /api/me reflects the new (trimmed) username.
              expect(me.json()).toEqual({ username: change.username.trim() });
            } else {
              // Password-only change leaves the username untouched.
              expect(me.json()).toEqual({ username: INITIAL_USERNAME });
            }
          } finally {
            await created.app.close();
            created.cleanup();
          }
        }),
        { numRuns: NUM_RUNS },
      );
    },
    TEST_TIMEOUT_MS,
  );
});

// ---------------------------------------------------------------------------
// Task 3.6 — Example route tests for happy paths
// ---------------------------------------------------------------------------
describe('Feature: global-config-page, credentials route happy paths', () => {
  let cleanup: (() => void) | undefined;
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  it('valid username change -> 200, adminUsername updated, GET /api/me reflects it (Req 5.2, 5.3, 6.6)', async () => {
    const created = setupApp();
    app = created.app;
    cleanup = created.cleanup;
    const { db } = created;

    await completeSetup(app);
    const cookie = await login(app);

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/credentials',
      headers: { cookie },
      payload: { username: 'new-admin' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ username: 'new-admin' });

    const { adminUsername } = await readStoredCredentials(db);
    expect(adminUsername).toBe('new-admin');

    // Session stays valid and now reports the new username.
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ username: 'new-admin' });
  });

  it('valid password change -> 200, session valid, new password logs in and old fails (Req 6.2, 6.6, 6.7)', async () => {
    const created = setupApp();
    app = created.app;
    cleanup = created.cleanup;

    await completeSetup(app);
    const cookie = await login(app);

    const newPassword = 'brand-new-password';
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/credentials',
      headers: { cookie },
      payload: { password: newPassword, passwordConfirm: newPassword },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ username: INITIAL_USERNAME });

    // Session remains authenticated after the password change.
    const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ username: INITIAL_USERNAME });

    // The new password logs in.
    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: INITIAL_USERNAME, password: newPassword },
    });
    expect(newLogin.statusCode).toBe(200);

    // The old password no longer authenticates.
    const oldLogin = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: INITIAL_USERNAME, password: INITIAL_PASSWORD },
    });
    expect(oldLogin.statusCode).toBe(401);
  });

  it('combined username + password change -> 200 and both take effect (Req 5.2, 5.3, 6.2)', async () => {
    const created = setupApp();
    app = created.app;
    cleanup = created.cleanup;
    const { db } = created;

    await completeSetup(app);
    const cookie = await login(app);

    const newPassword = 'combined-new-password';
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/credentials',
      headers: { cookie },
      payload: { username: 'combo-admin', password: newPassword },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ username: 'combo-admin' });

    const { adminUsername } = await readStoredCredentials(db);
    expect(adminUsername).toBe('combo-admin');

    const newLogin = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'combo-admin', password: newPassword },
    });
    expect(newLogin.statusCode).toBe(200);
  });

  it('SettingsNotInitializedError path -> 404 when no settings row exists (Req 5.6)', async () => {
    // Through the full admin listener the handler's 404 branch is unreachable:
    // requireAuth runs first, and logging in requires a settings row. To
    // exercise the SettingsNotInitializedError -> 404 mapping directly, register
    // the settings routes on a bare Fastify instance (no auth hook) against a
    // freshly migrated DB with no settings row. `updateCredentials` throws
    // before any session handling, so no session plugin is needed here.
    const created = createTestDb();
    cleanup = created.cleanup;
    const bareApp = Fastify() as unknown as FastifyInstance;
    registerSettingsRoutes(bareApp, created.db);
    app = bareApp;
    await bareApp.ready();

    // Intentionally do NOT run setup: the settings row is absent.
    const response = await bareApp.inject({
      method: 'PATCH',
      url: '/api/credentials',
      payload: { username: 'someone' },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toHaveProperty('error');
  });

  it('unauthenticated PATCH /api/credentials on the admin listener -> 401 (requireAuth)', async () => {
    // Complements the 404 test: on the full admin listener the route is gated
    // by requireAuth, so an unauthenticated request is rejected before the
    // handler regardless of settings state.
    const created = setupApp();
    app = created.app;
    cleanup = created.cleanup;

    await completeSetup(app);

    const response = await app.inject({
      method: 'PATCH',
      url: '/api/credentials',
      payload: { username: 'someone' },
    });

    expect(response.statusCode).toBe(401);
  });
});
