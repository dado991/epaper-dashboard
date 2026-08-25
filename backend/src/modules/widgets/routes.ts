import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import {
  createWidget,
  deleteWidget,
  getWidget,
  listWidgets,
  previewWidgetData,
  updateWidget,
  WidgetNotFoundError,
  WidgetTypeNotFoundError,
} from './service.js';
import { getRegisteredTypes } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';
import * as schema from '../../db/schema.js';

/**
 * Returns a ProviderContext by reading system settings from the DB.
 * Falls back to sensible defaults if no settings row exists yet.
 */
async function getProviderContext(db: DbClient): Promise<ProviderContext> {
  const settingsRow = await db.query.settings.findFirst();
  return {
    timezone: settingsRow?.timezone ?? 'UTC',
    unitSystem: (settingsRow?.unitSystem as 'metric' | 'imperial') ?? 'metric',
  };
}

interface CreateWidgetBody {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  refreshIntervalSeconds?: unknown;
}

interface UpdateWidgetBody {
  name?: unknown;
  type?: unknown;
  config?: unknown;
  refreshIntervalSeconds?: unknown;
}

interface IdParams {
  id: string;
}

/**
 * Registers widget CRUD endpoints and the preview-data debug endpoint on
 * the admin listener. All routes are protected by the auth hook (admin
 * routes require a valid session).
 */
export function registerWidgetRoutes(app: FastifyInstance, db: DbClient): void {
  // GET /api/widgets — list all widgets
  app.get('/api/widgets', async () => {
    return listWidgets(db);
  });

  // GET /api/widgets/types — list registered provider types
  app.get('/api/widgets/types', async () => {
    return { types: getRegisteredTypes() };
  });

  // GET /api/widgets/:id — get a single widget
  app.get<{ Params: IdParams }>('/api/widgets/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      return await getWidget(db, id);
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // POST /api/widgets — create a widget
  app.post<{ Body: CreateWidgetBody }>('/api/widgets', async (request, reply) => {
    const { name, type, config, refreshIntervalSeconds } = request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (typeof type !== 'string' || type.trim().length === 0) {
      return reply.code(400).send({ error: 'type is required' });
    }
    if (refreshIntervalSeconds !== undefined) {
      if (typeof refreshIntervalSeconds !== 'number' || refreshIntervalSeconds < 0) {
        return reply.code(400).send({ error: 'refreshIntervalSeconds must be a non-negative number' });
      }
    }

    try {
      const widget = await createWidget(db, {
        name,
        type,
        config,
        refreshIntervalSeconds: refreshIntervalSeconds as number | undefined,
      });
      return reply.code(201).send(widget);
    } catch (error) {
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // PATCH /api/widgets/:id — update a widget
  app.patch<{ Params: IdParams; Body: UpdateWidgetBody }>('/api/widgets/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    const { name, type, config, refreshIntervalSeconds } = request.body ?? {};

    const input: Record<string, unknown> = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return reply.code(400).send({ error: 'name must be a non-empty string' });
      }
      input.name = name;
    }
    if (type !== undefined) {
      if (typeof type !== 'string' || type.trim().length === 0) {
        return reply.code(400).send({ error: 'type must be a non-empty string' });
      }
      input.type = type;
    }
    if (config !== undefined) {
      input.config = config;
    }
    if (refreshIntervalSeconds !== undefined) {
      if (typeof refreshIntervalSeconds !== 'number' || refreshIntervalSeconds < 0) {
        return reply.code(400).send({ error: 'refreshIntervalSeconds must be a non-negative number' });
      }
      input.refreshIntervalSeconds = refreshIntervalSeconds;
    }

    try {
      return await updateWidget(db, id, input);
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // DELETE /api/widgets/:id — delete a widget
  app.delete<{ Params: IdParams }>('/api/widgets/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      await deleteWidget(db, id);
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // POST /api/widgets/:id/preview-data — run provider fetch and return data
  app.post<{ Params: IdParams }>('/api/widgets/:id/preview-data', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid widget ID' });
    }

    try {
      const ctx = await getProviderContext(db);
      const data = await previewWidgetData(db, id, ctx);
      return { data };
    } catch (error) {
      if (error instanceof WidgetNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      if (error instanceof WidgetTypeNotFoundError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });
}
