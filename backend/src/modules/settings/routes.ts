import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import { completeSetup, isSetupComplete, SetupAlreadyCompleteError, verifyCredentials } from './service.js';

const UNIT_SYSTEMS = new Set(['metric', 'imperial']);

interface SetupBody {
  username?: unknown;
  password?: unknown;
  timezone?: unknown;
  unitSystem?: unknown;
}

interface LoginBody {
  username?: unknown;
  password?: unknown;
}

/**
 * Registers the first-run setup, login, and logout routes on the admin
 * listener (Requirement 9.1-9.3, 9.5). Must be registered together with
 * `@fastify/cookie` + `@fastify/session` and, if route protection is
 * desired, the `requireAuth` hook from `./authHook.js`.
 */
export function registerSettingsRoutes(app: FastifyInstance, db: DbClient): void {
  app.get('/api/setup/status', async () => {
    return { setupComplete: await isSetupComplete(db) };
  });

  app.post<{ Body: SetupBody }>('/api/setup', async (request, reply) => {
    const { username, password, timezone, unitSystem } = request.body ?? {};

    if (typeof username !== 'string' || username.trim().length === 0) {
      return reply.code(400).send({ error: 'username is required' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return reply.code(400).send({ error: 'password must be at least 8 characters' });
    }
    if (typeof timezone !== 'string' || timezone.trim().length === 0) {
      return reply.code(400).send({ error: 'timezone is required' });
    }
    if (typeof unitSystem !== 'string' || !UNIT_SYSTEMS.has(unitSystem)) {
      return reply.code(400).send({ error: "unitSystem must be 'metric' or 'imperial'" });
    }

    try {
      const created = await completeSetup(db, {
        username,
        password,
        timezone,
        unitSystem: unitSystem as 'metric' | 'imperial',
      });
      return reply.code(201).send({ id: created.id, username: created.username });
    } catch (error) {
      if (error instanceof SetupAlreadyCompleteError) {
        return reply.code(409).send({ error: error.message });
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
