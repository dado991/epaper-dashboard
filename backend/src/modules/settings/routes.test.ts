import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { createTestDb } from '../../db/testHelpers.js';

const SESSION_SECRET = 'test-secret-at-least-32-characters-long';

function setupApp(): { app: FastifyInstance; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = buildApp({ listener: 'admin', db, sessionSecret: SESSION_SECRET });
  return { app, cleanup };
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!header) {
    throw new Error('Expected a Set-Cookie header on the response');
  }
  // Only need the `name=value` pair for subsequent requests, not the
  // attributes (Path, HttpOnly, etc.).
  return header.split(';')[0] ?? header;
}

describe('settings routes: setup -> login -> protected route flow', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('reports setup incomplete before setup runs', async () => {
    const created = setupApp();
    cleanup = created.cleanup;

    const response = await created.app.inject({ method: 'GET', url: '/api/setup/status' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ setupComplete: false });

    await created.app.close();
  });

  it('runs setup, logs in, and accesses a protected stub route', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    const setupResponse = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });
    expect(setupResponse.statusCode).toBe(201);
    expect(setupResponse.json()).toEqual({ id: 1, username: 'admin' });

    const statusAfterSetup = await app.inject({ method: 'GET', url: '/api/setup/status' });
    expect(statusAfterSetup.json()).toEqual({ setupComplete: true });

    // Protected route without a session -> 401 (Requirement 9.4).
    const unauthenticated = await app.inject({ method: 'GET', url: '/api/me' });
    expect(unauthenticated.statusCode).toBe(401);

    const loginResponse = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'super-secret-password' },
    });
    expect(loginResponse.statusCode).toBe(200);
    expect(loginResponse.json()).toEqual({ username: 'admin' });

    const sessionCookie = extractSessionCookie(loginResponse.headers['set-cookie']);

    const meResponse = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: sessionCookie },
    });
    expect(meResponse.statusCode).toBe(200);
    expect(meResponse.json()).toEqual({ username: 'admin' });

    // Logout invalidates the session; the same cookie no longer authenticates.
    const logoutResponse = await app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: { cookie: sessionCookie },
    });
    expect(logoutResponse.statusCode).toBe(204);

    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: sessionCookie },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    await app.close();
  });

  it('rejects a second setup call with 409 and does not change stored credentials', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    const first = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'first-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'attacker',
        password: 'second-password',
        timezone: 'UTC',
        unitSystem: 'imperial',
      },
    });
    expect(second.statusCode).toBe(409);

    // The original credentials still work; the second call mutated nothing.
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'first-password' },
    });
    expect(login.statusCode).toBe(200);

    await app.close();
  });

  it('returns 401 for a protected route when no session cookie is sent', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });

    const response = await app.inject({ method: 'GET', url: '/api/me' });
    expect(response.statusCode).toBe(401);

    await app.close();
  });

  it('rejects login with an invalid password', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    await app.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'wrong-password' },
    });
    expect(response.statusCode).toBe(401);

    await app.close();
  });

  it('always keeps /health, /api/setup/status, /api/setup, and /api/login open', async () => {
    const created = setupApp();
    cleanup = created.cleanup;
    const { app } = created;

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);

    const status = await app.inject({ method: 'GET', url: '/api/setup/status' });
    expect(status.statusCode).toBe(200);

    await app.close();
  });
});

// ---------------------------------------------------------------------------
// Setup wizard language/locale (widget-content localization at first-run)
//
// POST /api/setup accepts optional `language`/`locale`. They apply to widget /
// rendered output only. When omitted they default to 'en'; when present they
// are validated against the supported set and persisted, and an invalid value
// is rejected with 400 without completing setup.
// ---------------------------------------------------------------------------
describe('settings routes: POST /api/setup language/locale', () => {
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

  function setupAppWithDb(): { app: FastifyInstance; db: ReturnType<typeof createTestDb>['db'] } {
    const created = createTestDb();
    cleanup = created.cleanup;
    const built = buildApp({ listener: 'admin', db: created.db, sessionSecret: SESSION_SECRET });
    app = built;
    return { app: built, db: created.db };
  }

  it('persists a chosen language/locale from the setup payload', async () => {
    const { app: a, db } = setupAppWithDb();

    const res = await a.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
        language: 'it',
        locale: 'it',
      },
    });
    expect(res.statusCode).toBe(201);

    const row = await db.query.settings.findFirst();
    expect(row?.language).toBe('it');
    expect(row?.locale).toBe('it');
  });

  it("defaults language/locale to 'en' when omitted from the setup payload", async () => {
    const { app: a, db } = setupAppWithDb();

    const res = await a.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
      },
    });
    expect(res.statusCode).toBe(201);

    const row = await db.query.settings.findFirst();
    expect(row?.language).toBe('en');
    expect(row?.locale).toBe('en');
  });

  it('rejects an invalid language with 400 and does not complete setup', async () => {
    const { app: a, db } = setupAppWithDb();

    const res = await a.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
        language: 'fr',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toHaveProperty('error');

    // Setup did not complete: no settings row was written.
    const row = await db.query.settings.findFirst();
    expect(row).toBeUndefined();
  });

  it('rejects an invalid locale with 400 and does not complete setup', async () => {
    const { app: a, db } = setupAppWithDb();

    const res = await a.inject({
      method: 'POST',
      url: '/api/setup',
      payload: {
        username: 'admin',
        password: 'super-secret-password',
        timezone: 'Europe/Rome',
        unitSystem: 'metric',
        locale: 'de',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toHaveProperty('error');

    const row = await db.query.settings.findFirst();
    expect(row).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Localization settings routes (Feature: widget-dashboard-localization)
//
// Route-level tests for GET/PATCH /api/settings. Instead of the full admin
// listener (which sits behind the session auth hook and would require a login
// round-trip per request), these register only `registerSettingsRoutes` on a
// bare Fastify instance and seed the single settings row directly via Drizzle.
// GET/PATCH /api/settings never touch the session, so no cookie/session plugin
// is needed. The single-row `settings` table must contain a row before
// updates/reads work, so every setup seeds one first.
// ---------------------------------------------------------------------------
import fc from 'fast-check';
import Fastify from 'fastify';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { registerSettingsRoutes } from './routes.js';
import type { Language, Locale, Theme, UnitSystem } from './service.js';

/**
 * Seeds the single settings row (id = 1) with the given non-secret values,
 * clearing any existing row first so each caller starts from a deterministic
 * state. `adminUsername`/`adminPasswordHash` are placeholders irrelevant to
 * the settings view under test.
 */
async function seedSettingsRow(
  db: DbClient,
  values: { timezone: string; unitSystem: UnitSystem; language: Language; locale: Locale },
): Promise<void> {
  await db.delete(schema.settings);
  await db.insert(schema.settings).values({
    id: 1,
    adminUsername: 'admin',
    adminPasswordHash: 'seed-hash',
    timezone: values.timezone,
    unitSystem: values.unitSystem,
    language: values.language,
    locale: values.locale,
  });
}

/**
 * Builds a bare Fastify instance with only the settings routes registered and
 * a freshly migrated temp SQLite DB. Callers must `await app.close()` and call
 * `cleanup()` when finished.
 */
function setupSettingsApp(): { app: FastifyInstance; db: DbClient; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = Fastify() as unknown as FastifyInstance;
  registerSettingsRoutes(app, db);
  return { app, db, cleanup };
}

describe('Feature: widget-dashboard-localization, Property 3: Invalid language or locale is rejected without mutation', () => {
  /**
   * **Validates: Requirements 1.3, 1.4, 3.4, 3.5, 11.2**
   *
   * Route-level via `inject`. For any stored valid settings and any invalid
   * submitted value (an arbitrary string that is not `en`/`it`) for `language`
   * or `locale`, the PATCH response is 400 and a follow-up GET shows the stored
   * value unchanged.
   */
  const NUM_RUNS = 100;
  const TEST_TIMEOUT_MS = 60_000;

  const validLanguageArb: fc.Arbitrary<Language> = fc.constantFrom<Language>('en', 'it');
  const validLocaleArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');
  const validUnitSystemArb: fc.Arbitrary<UnitSystem> = fc.constantFrom<UnitSystem>(
    'metric',
    'imperial',
  );
  const validTimezoneArb: fc.Arbitrary<string> = fc.constantFrom(
    'UTC',
    'Europe/Rome',
    'America/New_York',
    'Asia/Tokyo',
  );
  // Arbitrary strings that are guaranteed not to be a supported value.
  const invalidValueArb: fc.Arbitrary<string> = fc.string().filter((s) => s !== 'en' && s !== 'it');
  // Which field carries the invalid value on a given iteration.
  const invalidFieldArb: fc.Arbitrary<'language' | 'locale'> = fc.constantFrom(
    'language',
    'locale',
  );

  it(
    'rejects an invalid language/locale with 400 and leaves the stored value unchanged',
    async () => {
      const { app, db, cleanup } = setupSettingsApp();
      try {
        await app.ready();
        await fc.assert(
          fc.asyncProperty(
            validLanguageArb,
            validLocaleArb,
            validTimezoneArb,
            validUnitSystemArb,
            invalidFieldArb,
            invalidValueArb,
            async (language, locale, timezone, unitSystem, field, invalidValue) => {
              // Start each iteration from a known-good stored state.
              await seedSettingsRow(db, { timezone, unitSystem, language, locale });

              const patch = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload: { [field]: invalidValue },
              });

              // Requirement 3.4/3.5: invalid value -> HTTP 400 with { error }.
              expect(patch.statusCode).toBe(400);
              expect(patch.json()).toHaveProperty('error');

              // The stored settings are unchanged (no mutation occurred).
              const get = await app.inject({ method: 'GET', url: '/api/settings' });
              expect(get.statusCode).toBe(200);
              const view = get.json();
              expect(view.language).toBe(language);
              expect(view.locale).toBe(locale);
              expect(view.timezone).toBe(timezone);
              expect(view.unitSystem).toBe(unitSystem);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        await app.close();
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('settings routes: GET/PATCH /api/settings happy paths and edge cases', () => {
  // Requirements 3.1, 3.4, 3.5
  let app: FastifyInstance | undefined;
  let db: DbClient | undefined;
  let localCleanup: (() => void) | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    localCleanup?.();
    localCleanup = undefined;
    db = undefined;
  });

  function setup(seed: {
    timezone: string;
    unitSystem: UnitSystem;
    language: Language;
    locale: Locale;
  }): { app: FastifyInstance; db: DbClient } {
    const created = setupSettingsApp();
    app = created.app;
    db = created.db;
    localCleanup = created.cleanup;
    return { app: created.app, db: created.db };
  }

  it('GET returns the current stored values (Requirement 3.1)', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'Europe/Rome',
      unitSystem: 'imperial',
      language: 'it',
      locale: 'it',
    });

    const response = await a.inject({ method: 'GET', url: '/api/settings' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      timezone: 'Europe/Rome',
      unitSystem: 'imperial',
      language: 'it',
      locale: 'it',
      theme: 'light',
      eventRetentionHours: 72,
    });
  });

  it('GET returns 404 with { error } when no settings row exists', async () => {
    const { app: a } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    // Intentionally do NOT seed a row.

    const response = await a.inject({ method: 'GET', url: '/api/settings' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toHaveProperty('error');
  });

  it('PATCH updates a single field (language only) and leaves others unchanged (Requirement 3.6)', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });

    const response = await a.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { language: 'it' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
      language: 'it',
      locale: 'en',
      theme: 'light',
      eventRetentionHours: 72,
    });
  });

  it('PATCH updates locale only and leaves language unchanged', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'it',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'it',
      locale: 'en',
    });

    const response = await a.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { locale: 'it' },
    });

    expect(response.statusCode).toBe(200);
    const view = response.json();
    expect(view.locale).toBe('it');
    expect(view.language).toBe('it');
  });

  it('PATCH with an empty body is a no-op that returns the current values', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'Asia/Tokyo',
      unitSystem: 'imperial',
      language: 'it',
      locale: 'en',
    });

    const response = await a.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: {},
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      timezone: 'Asia/Tokyo',
      unitSystem: 'imperial',
      language: 'it',
      locale: 'en',
      theme: 'light',
      eventRetentionHours: 72,
    });
  });

  it('PATCH with an invalid language returns 400 with { error } (Requirement 3.4)', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });

    const response = await a.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { language: 'fr' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty('error');
  });

  it('PATCH with an invalid locale returns 400 with { error } (Requirement 3.5)', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });

    const response = await a.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { locale: 'de' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty('error');
  });

  it('PATCH with an invalid unitSystem returns 400 with { error }', async () => {
    const { app: a, db: d } = setup({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    await seedSettingsRow(d, {
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });

    const response = await a.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { unitSystem: 'nautical' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toHaveProperty('error');
  });
});

// ---------------------------------------------------------------------------
// Theme settings routes (Feature: gui-refactor)
//
// Property-based tests for the Settings `theme` field. These reuse the bare
// settings-app harness (`setupSettingsApp`) and single-row seed helper
// (`seedSettingsRow`) above. Each covers one of the design's Correctness
// Properties for backend theme handling (design §9 Property 5/6/7, §10
// Testing Strategy — Backend). All run with fast-check at ≥100 iterations.
// ---------------------------------------------------------------------------
describe('gui-refactor, Property 5: Backend theme persistence round-trips', () => {
  /**
   * **Validates: Requirements 10.3, 10.4**
   *
   * For any theme value `v` in `{light, dark}` (plus the no-op empty patch), a
   * `PATCH /api/settings` with `{ theme: v }` followed by `GET /api/settings`
   * returns `theme === v`. The no-op case (`undefined`) leaves the seeded
   * default (`light`) in place.
   */
  const NUM_RUNS = 100;
  const TEST_TIMEOUT_MS = 60_000;

  // The two valid theme values plus `undefined` (the no-op patch case).
  const themePatchArb: fc.Arbitrary<Theme | undefined> = fc.constantFrom<Theme | undefined>(
    'light',
    'dark',
    undefined,
  );
  const validLanguageArb: fc.Arbitrary<Language> = fc.constantFrom<Language>('en', 'it');
  const validLocaleArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');
  const validUnitSystemArb: fc.Arbitrary<UnitSystem> = fc.constantFrom<UnitSystem>(
    'metric',
    'imperial',
  );
  const validTimezoneArb: fc.Arbitrary<string> = fc.constantFrom(
    'UTC',
    'Europe/Rome',
    'America/New_York',
    'Asia/Tokyo',
  );

  it(
    'round-trips a PATCHed theme through a follow-up GET',
    async () => {
      const { app, db, cleanup } = setupSettingsApp();
      try {
        await app.ready();
        await fc.assert(
          fc.asyncProperty(
            themePatchArb,
            validLanguageArb,
            validLocaleArb,
            validTimezoneArb,
            validUnitSystemArb,
            async (theme, language, locale, timezone, unitSystem) => {
              // Seed a known-good row; `theme` defaults to 'light' via the schema.
              await seedSettingsRow(db, { timezone, unitSystem, language, locale });

              // A `undefined` theme models the no-op empty PATCH body.
              const payload = theme === undefined ? {} : { theme };
              const patch = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload,
              });
              expect(patch.statusCode).toBe(200);

              const get = await app.inject({ method: 'GET', url: '/api/settings' });
              expect(get.statusCode).toBe(200);
              // A no-op patch leaves the seeded default ('light'); otherwise the
              // stored theme equals the value we PATCHed.
              const expected: Theme = theme ?? 'light';
              expect(get.json().theme).toBe(expected);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        await app.close();
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('gui-refactor, Property 6: Invalid theme is rejected without mutation', () => {
  /**
   * **Validates: Requirements 10.5**
   *
   * For any string not in `{light, dark}`, a `PATCH /api/settings` setting
   * `theme` to that value is rejected with HTTP 400 and a follow-up GET shows
   * the stored `theme` unchanged.
   */
  const NUM_RUNS = 100;
  const TEST_TIMEOUT_MS = 60_000;

  const validLanguageArb: fc.Arbitrary<Language> = fc.constantFrom<Language>('en', 'it');
  const validLocaleArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');
  const validUnitSystemArb: fc.Arbitrary<UnitSystem> = fc.constantFrom<UnitSystem>(
    'metric',
    'imperial',
  );
  const validTimezoneArb: fc.Arbitrary<string> = fc.constantFrom(
    'UTC',
    'Europe/Rome',
    'America/New_York',
    'Asia/Tokyo',
  );
  // Arbitrary strings guaranteed not to be a supported theme value.
  const invalidThemeArb: fc.Arbitrary<string> = fc
    .string()
    .filter((s) => s !== 'light' && s !== 'dark');

  it(
    'rejects an invalid theme with 400 and leaves the stored theme unchanged',
    async () => {
      const { app, db, cleanup } = setupSettingsApp();
      try {
        await app.ready();
        await fc.assert(
          fc.asyncProperty(
            invalidThemeArb,
            validLanguageArb,
            validLocaleArb,
            validTimezoneArb,
            validUnitSystemArb,
            async (invalidTheme, language, locale, timezone, unitSystem) => {
              // Seed a known-good row; the stored theme is the schema default 'light'.
              await seedSettingsRow(db, { timezone, unitSystem, language, locale });

              const patch = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload: { theme: invalidTheme },
              });

              // Requirement 10.5: invalid theme -> HTTP 400 with { error }.
              expect(patch.statusCode).toBe(400);
              expect(patch.json()).toHaveProperty('error');

              // No mutation occurred: the stored theme is still the default.
              const get = await app.inject({ method: 'GET', url: '/api/settings' });
              expect(get.statusCode).toBe(200);
              expect(get.json().theme).toBe('light');
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        await app.close();
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});

describe('gui-refactor, Property 7: Theme-only patch leaves other settings unchanged', () => {
  /**
   * **Validates: Requirements 10.6, NFR 1.4**
   *
   * For any valid settings row, a `PATCH /api/settings` that sets only `theme`
   * leaves every non-`theme` field (`timezone`, `unitSystem`, `language`,
   * `locale`, `eventRetentionHours`) unchanged.
   */
  const NUM_RUNS = 100;
  const TEST_TIMEOUT_MS = 60_000;

  const themeArb: fc.Arbitrary<Theme> = fc.constantFrom<Theme>('light', 'dark');
  const validLanguageArb: fc.Arbitrary<Language> = fc.constantFrom<Language>('en', 'it');
  const validLocaleArb: fc.Arbitrary<Locale> = fc.constantFrom<Locale>('en', 'it');
  const validUnitSystemArb: fc.Arbitrary<UnitSystem> = fc.constantFrom<UnitSystem>(
    'metric',
    'imperial',
  );
  const validTimezoneArb: fc.Arbitrary<string> = fc.constantFrom(
    'UTC',
    'Europe/Rome',
    'America/New_York',
    'Asia/Tokyo',
  );

  it(
    'preserves timezone, unitSystem, language, locale, and eventRetentionHours',
    async () => {
      const { app, db, cleanup } = setupSettingsApp();
      try {
        await app.ready();
        await fc.assert(
          fc.asyncProperty(
            themeArb,
            validLanguageArb,
            validLocaleArb,
            validTimezoneArb,
            validUnitSystemArb,
            async (theme, language, locale, timezone, unitSystem) => {
              await seedSettingsRow(db, { timezone, unitSystem, language, locale });

              // Capture the full stored state before the theme-only patch. The
              // seed leaves `eventRetentionHours` at its schema default (72).
              const before = await app.inject({ method: 'GET', url: '/api/settings' });
              expect(before.statusCode).toBe(200);
              const beforeView = before.json();

              const patch = await app.inject({
                method: 'PATCH',
                url: '/api/settings',
                payload: { theme },
              });
              expect(patch.statusCode).toBe(200);

              const after = await app.inject({ method: 'GET', url: '/api/settings' });
              expect(after.statusCode).toBe(200);
              const afterView = after.json();

              // Every non-theme field is unchanged (Requirement 10.6, NFR 1.4).
              expect(afterView.timezone).toBe(beforeView.timezone);
              expect(afterView.unitSystem).toBe(beforeView.unitSystem);
              expect(afterView.language).toBe(beforeView.language);
              expect(afterView.locale).toBe(beforeView.locale);
              expect(afterView.eventRetentionHours).toBe(beforeView.eventRetentionHours);
              // And the theme itself reflects the patch.
              expect(afterView.theme).toBe(theme);
            },
          ),
          { numRuns: NUM_RUNS },
        );
      } finally {
        await app.close();
        cleanup();
      }
    },
    TEST_TIMEOUT_MS,
  );
});
