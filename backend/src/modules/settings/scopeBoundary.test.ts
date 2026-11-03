import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import { registerWidgetRoutes } from '../widgets/routes.js';
import { registerSettingsRoutes } from './routes.js';
import type { Language, Locale, UnitSystem } from './service.js';

// ---------------------------------------------------------------------------
// Scope-boundary smoke test (Feature: widget-dashboard-localization, Task 12.2)
//
// Requirement 11.1: THE Localization_System SHALL apply `language` and
// `locale` to Rendered_Output only. The admin API (the settings/widget CRUD
// surface served on the admin listener) must therefore be *unaffected* by the
// configured `language`/`locale`: its JSON responses stay English/structural
// and do not get localized.
//
// This test registers only the settings and widget routes on a bare Fastify
// instance (the same pattern the localization route tests use to avoid the
// session-auth round-trip), seeds a settings row plus a representative widget,
// then compares the admin API JSON responses with `en`/`en` against the exact
// same requests after switching the stored settings to `it`/`it`. Equal
// responses demonstrate localization does not leak into admin output.
// ---------------------------------------------------------------------------

/**
 * Seeds the single settings row (id = 1) with the given non-secret values,
 * clearing any existing row first so each test starts deterministic.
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
 * Seeds a representative widget row directly (bypassing the preview-render
 * infrastructure) so the admin list/detail endpoints have something to return.
 * Returns the inserted widget id.
 */
async function seedWidget(db: DbClient): Promise<number> {
  const [inserted] = await db
    .insert(schema.widgets)
    .values({
      name: 'Living room weather',
      type: 'weather',
      config: JSON.stringify({ provider: 'met-no', latitude: 41.9, longitude: 12.5 }),
      minFetchIntervalSeconds: 3600,
      lastFetchStatus: 'pending',
    })
    .returning();
  return inserted!.id;
}

/**
 * Builds a bare Fastify instance with only the settings + widget routes and a
 * freshly migrated temp SQLite DB (no session/auth plugins, mirroring the
 * localization route tests). Widget routes are registered without render
 * infrastructure so no external calls happen.
 */
function setupApp(): { app: FastifyInstance; db: DbClient; cleanup: () => void } {
  const { db, cleanup } = createTestDb();
  const app = Fastify() as unknown as FastifyInstance;
  registerSettingsRoutes(app, db);
  registerWidgetRoutes(app, db);
  return { app, db, cleanup };
}

/**
 * Collects the admin API responses that could conceivably be localized into a
 * single comparable snapshot: the widget list, the registered widget types,
 * and a single widget's detail. Records status code and parsed JSON body per
 * endpoint so a change in either would surface.
 */
async function snapshotAdminApi(
  app: FastifyInstance,
  widgetId: number,
): Promise<Record<string, { statusCode: number; body: unknown }>> {
  const [list, types, detail, settings] = await Promise.all([
    app.inject({ method: 'GET', url: '/api/widgets' }),
    app.inject({ method: 'GET', url: '/api/widgets/types' }),
    app.inject({ method: 'GET', url: `/api/widgets/${widgetId}` }),
    app.inject({ method: 'GET', url: '/api/settings' }),
  ]);

  return {
    'GET /api/widgets': { statusCode: list.statusCode, body: list.json() },
    'GET /api/widgets/types': { statusCode: types.statusCode, body: types.json() },
    'GET /api/widgets/:id': { statusCode: detail.statusCode, body: detail.json() },
    // The settings endpoint intentionally *does* reflect language/locale (it is
    // the configuration surface, not localized output), so it is excluded from
    // the equality assertion below and only kept here for documentation.
    'GET /api/settings': { statusCode: settings.statusCode, body: settings.json() },
  };
}

describe('Feature: widget-dashboard-localization, scope boundary: admin API is unaffected by language/locale (Requirement 11.1)', () => {
  let app: FastifyInstance | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(async () => {
    if (app) {
      await app.close();
      app = undefined;
    }
    cleanup?.();
    cleanup = undefined;
  });

  it('returns identical admin widget API responses regardless of the configured language/locale', async () => {
    const created = setupApp();
    app = created.app;
    cleanup = created.cleanup;
    const { db } = created;
    await app.ready();

    // Baseline: English language + English locale.
    await seedSettingsRow(db, {
      timezone: 'Europe/Rome',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
    });
    const widgetId = await seedWidget(db);

    const englishSnapshot = await snapshotAdminApi(app, widgetId);

    // Sanity: baseline admin responses succeed.
    expect(englishSnapshot['GET /api/widgets']?.statusCode).toBe(200);
    expect(englishSnapshot['GET /api/widgets/types']?.statusCode).toBe(200);
    expect(englishSnapshot['GET /api/widgets/:id']?.statusCode).toBe(200);

    // Switch localization to Italian via the settings API (the supported path
    // an administrator would use), and confirm the change actually persisted.
    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      payload: { language: 'it', locale: 'it' },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({ language: 'it', locale: 'it' });

    const italianSnapshot = await snapshotAdminApi(app, widgetId);

    // Core assertion (Requirement 11.1): the admin widget API responses are
    // byte-for-byte identical across the language/locale switch. Localization
    // applies only to Rendered_Output, so none of it leaks into admin JSON.
    expect(italianSnapshot['GET /api/widgets']).toEqual(englishSnapshot['GET /api/widgets']);
    expect(italianSnapshot['GET /api/widgets/types']).toEqual(
      englishSnapshot['GET /api/widgets/types'],
    );
    expect(italianSnapshot['GET /api/widgets/:id']).toEqual(
      englishSnapshot['GET /api/widgets/:id'],
    );

    // The widget name/type/config stay in their stored English form; the
    // Italian setting does not translate or reformat admin payloads.
    const italianList = italianSnapshot['GET /api/widgets']?.body as Array<{
      name: string;
      type: string;
    }>;
    expect(italianList[0]?.name).toBe('Living room weather');
    expect(italianList[0]?.type).toBe('weather');

    // Meanwhile the settings surface itself *does* reflect the new config,
    // proving the switch took effect (so the equality above is meaningful, not
    // a false positive from an ignored update).
    expect(italianSnapshot['GET /api/settings']?.body).toMatchObject({
      language: 'it',
      locale: 'it',
    });
    expect(englishSnapshot['GET /api/settings']?.body).toMatchObject({
      language: 'en',
      locale: 'en',
    });
  });
});
