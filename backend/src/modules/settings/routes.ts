import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import { recordEvent } from '../events/recorder.js';
import { isValidRetention } from '../events/retention.js';
import { pruneEvents } from '../events/service.js';
import type {
  CredentialsUpdate,
  Language,
  Locale,
  SettingsUpdate,
  Theme,
  UnitSystem,
} from './service.js';
import {
  completeSetup,
  getSettings,
  getSetupStatus,
  MIN_PASSWORD_LENGTH,
  MissingSetupFieldsError,
  SettingsNotInitializedError,
  SetupAlreadyCompleteError,
  SUPPORTED_LANGUAGES,
  SUPPORTED_LOCALES,
  SUPPORTED_THEMES,
  updateCredentials,
  updateSettings,
  verifyCredentials,
} from './service.js';

const UNIT_SYSTEMS = new Set(['metric', 'imperial']);

interface SetupBody {
  username?: unknown;
  password?: unknown;
  timezone?: unknown;
  unitSystem?: unknown;
  language?: unknown;
  locale?: unknown;
}

interface LoginBody {
  username?: unknown;
  password?: unknown;
}

interface SettingsUpdateBody {
  timezone?: unknown;
  unitSystem?: unknown;
  language?: unknown;
  locale?: unknown;
  theme?: unknown;
  eventRetentionHours?: unknown;
}

interface CredentialsUpdateBody {
  username?: unknown;
  password?: unknown;
  passwordConfirm?: unknown;
}

/**
 * Registers the first-run setup, login, and logout routes on the admin
 * listener (Requirement 9.1-9.3, 9.5). Must be registered together with
 * `@fastify/cookie` + `@fastify/session` and, if route protection is
 * desired, the `requireAuth` hook from `./authHook.js`.
 */
export function registerSettingsRoutes(app: FastifyInstance, db: DbClient): void {
  app.get('/api/setup/status', async () => {
    // Returns `setupComplete` plus a `reason` so the GUI can route a fresh
    // install to the full wizard but a post-restore installation (settings row
    // present, admin password missing) to a credentials-only page.
    return getSetupStatus(db);
  });

  app.post<{ Body: SetupBody }>('/api/setup', async (request, reply) => {
    const { username, password, timezone, unitSystem, language, locale } = request.body ?? {};

    if (typeof username !== 'string' || username.trim().length === 0) {
      return reply.code(400).send({ error: 'username is required' });
    }
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      return reply.code(400).send({ error: 'password must be at least 8 characters' });
    }

    // timezone/unitSystem are mandatory only for a fresh install. Post-restore
    // (a settings row already exists) the credentials-only page omits them and
    // the restored values are kept, so we require them conditionally.
    const { reason } = await getSetupStatus(db);
    const credentialsOnly = reason === 'credentials-required';

    if (!credentialsOnly) {
      if (typeof timezone !== 'string' || timezone.trim().length === 0) {
        return reply.code(400).send({ error: 'timezone is required' });
      }
      if (typeof unitSystem !== 'string' || !UNIT_SYSTEMS.has(unitSystem)) {
        return reply.code(400).send({ error: "unitSystem must be 'metric' or 'imperial'" });
      }
    } else {
      // Credentials-only: if the client nonetheless sends these, they must still
      // be well-formed; but completeSetup ignores them for an existing row.
      if (
        timezone !== undefined &&
        (typeof timezone !== 'string' || timezone.trim().length === 0)
      ) {
        return reply.code(400).send({ error: 'timezone is required' });
      }
      if (
        unitSystem !== undefined &&
        (typeof unitSystem !== 'string' || !UNIT_SYSTEMS.has(unitSystem))
      ) {
        return reply.code(400).send({ error: "unitSystem must be 'metric' or 'imperial'" });
      }
    }

    // language/locale are optional at setup; when present they must be supported.
    // They apply to widget/rendered output only, not the admin UI.
    if (
      language !== undefined &&
      (typeof language !== 'string' || !SUPPORTED_LANGUAGES.has(language as Language))
    ) {
      return reply.code(400).send({ error: "language must be 'en' or 'it'" });
    }
    if (
      locale !== undefined &&
      (typeof locale !== 'string' || !SUPPORTED_LOCALES.has(locale as Locale))
    ) {
      return reply.code(400).send({ error: "locale must be 'en' or 'it'" });
    }

    try {
      const created = await completeSetup(db, {
        username,
        password,
        ...(typeof timezone === 'string' ? { timezone } : {}),
        ...(typeof unitSystem === 'string'
          ? { unitSystem: unitSystem as 'metric' | 'imperial' }
          : {}),
        ...(language !== undefined ? { language: language as Language } : {}),
        ...(locale !== undefined ? { locale: locale as Locale } : {}),
      });
      return reply.code(201).send({ id: created.id, username: created.username });
    } catch (error) {
      if (error instanceof SetupAlreadyCompleteError) {
        return reply.code(409).send({ error: error.message });
      }
      if (error instanceof MissingSetupFieldsError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  app.get('/api/settings', async (_request, reply) => {
    const settings = await getSettings(db);
    if (!settings) {
      return reply.code(404).send({ error: 'Settings have not been initialized' });
    }
    return reply.code(200).send(settings);
  });

  app.patch<{ Body: SettingsUpdateBody }>('/api/settings', async (request, reply) => {
    const body = request.body ?? {};
    const patch: SettingsUpdate = {};

    // Validate every present field before any write, so an invalid field
    // guarantees no update occurs (Requirement 3.4, 3.5).
    if ('timezone' in body && body.timezone !== undefined) {
      if (typeof body.timezone !== 'string' || body.timezone.trim().length === 0) {
        return reply.code(400).send({ error: 'timezone is required' });
      }
      patch.timezone = body.timezone;
    }
    if ('unitSystem' in body && body.unitSystem !== undefined) {
      if (typeof body.unitSystem !== 'string' || !UNIT_SYSTEMS.has(body.unitSystem)) {
        return reply.code(400).send({ error: "unitSystem must be 'metric' or 'imperial'" });
      }
      patch.unitSystem = body.unitSystem as UnitSystem;
    }
    if ('language' in body && body.language !== undefined) {
      if (
        typeof body.language !== 'string' ||
        !SUPPORTED_LANGUAGES.has(body.language as Language)
      ) {
        return reply.code(400).send({ error: "language must be 'en' or 'it'" });
      }
      patch.language = body.language as Language;
    }
    if ('locale' in body && body.locale !== undefined) {
      if (typeof body.locale !== 'string' || !SUPPORTED_LOCALES.has(body.locale as Locale)) {
        return reply.code(400).send({ error: "locale must be 'en' or 'it'" });
      }
      patch.locale = body.locale as Locale;
    }
    if ('theme' in body && body.theme !== undefined) {
      if (typeof body.theme !== 'string' || !SUPPORTED_THEMES.has(body.theme as Theme)) {
        return reply.code(400).send({ error: "theme must be 'light' or 'dark'" });
      }
      patch.theme = body.theme as Theme;
    }
    if ('eventRetentionHours' in body && body.eventRetentionHours !== undefined) {
      if (
        typeof body.eventRetentionHours !== 'number' ||
        !isValidRetention(body.eventRetentionHours)
      ) {
        return reply
          .code(400)
          .send({
            error: 'eventRetentionHours must be one of the allowed values (12, 24, 72, 168)',
          });
      }
      patch.eventRetentionHours = body.eventRetentionHours;
    }

    const updated = await updateSettings(db, patch);

    // On a successful retention change, immediately prune events older than the
    // new window. Fire-and-forget and idempotent, so a prune failure never
    // breaks the settings save (Requirement 8.1).
    if (patch.eventRetentionHours !== undefined) {
      const cutoff = new Date(Date.now() - patch.eventRetentionHours * 3_600_000).toISOString();
      void pruneEvents(db, cutoff).catch(() => {
        /* fire-and-forget; idempotent */
      });
    }

    // Record one settings-updated event summarizing which keys changed. The
    // description lists only the changed field names, never their values and
    // never any admin credential (credentials are handled by a separate route).
    // Fire-and-forget with no entity reference (Requirements 13.1, 13.2, 13.3).
    const changedKeys = Object.keys(patch);
    if (changedKeys.length > 0) {
      recordEvent(db, {
        type: 'settings-updated',
        description: `Settings updated: ${changedKeys.join(', ')}`,
      });
    }

    return reply.code(200).send(updated);
  });

  app.patch<{ Body: CredentialsUpdateBody }>('/api/credentials', async (request, reply) => {
    const body = request.body ?? {};
    const update: CredentialsUpdate = {};

    // Validate every present field before any write, so an invalid field
    // guarantees no credential change occurs (Requirements 5.4, 6.6, 8.1).
    if ('username' in body && body.username !== undefined) {
      if (typeof body.username !== 'string' || body.username.trim().length === 0) {
        return reply.code(400).send({ error: 'username must be a non-empty string' });
      }
      update.username = body.username.trim();
    }
    if ('password' in body && body.password !== undefined) {
      if (typeof body.password !== 'string' || body.password.length < MIN_PASSWORD_LENGTH) {
        return reply.code(400).send({ error: 'password must be at least 8 characters' });
      }
      if (body.passwordConfirm !== undefined && body.passwordConfirm !== body.password) {
        return reply.code(400).send({ error: 'password and confirmation do not match' });
      }
      update.password = body.password;
    }

    if (update.username === undefined && update.password === undefined) {
      return reply.code(400).send({ error: 'no credential fields provided' });
    }

    try {
      const result = await updateCredentials(db, update);
      // Keep the session valid; reflect a username change in the session in place
      // so the admin is not logged out (Requirements 7.3, 10.3).
      if (update.username !== undefined) {
        request.session.set('username', result.username);
        await request.session.save();
      }
      return reply.code(200).send({ username: result.username });
    } catch (error) {
      if (error instanceof SettingsNotInitializedError) {
        return reply.code(404).send({ error: 'Settings have not been initialized' });
      }
      throw error;
    }
  });

  app.post<{ Body: LoginBody }>('/api/login', async (request, reply) => {
    const { username, password } = request.body ?? {};

    if (typeof username !== 'string' || typeof password !== 'string') {
      return reply.code(400).send({ error: 'username and password are required' });
    }

    const valid = await verifyCredentials(db, username, password);
    if (!valid) {
      return reply.code(401).send({ error: 'Invalid username or password' });
    }

    request.session.set('authenticated', true);
    request.session.set('username', username);
    await request.session.save();

    return reply.code(200).send({ username });
  });

  app.post('/api/logout', async (request, reply) => {
    await request.session.destroy();
    return reply.code(204).send();
  });
}
