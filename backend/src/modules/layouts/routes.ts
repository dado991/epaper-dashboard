/**
 * Layouts_API — HTTP route layer for the Flexible Layouts feature.
 *
 * Mirrors the dashboards module: route-layer shape/type validation (reject
 * non-string name, non-array sizes, etc. with 400) runs before the service,
 * which owns the business validation. Service errors are mapped to HTTP:
 *   - LayoutNotFoundError           -> 404
 *   - LayoutReadOnlyError           -> 409
 *   - LayoutInUseError              -> 409 ({ error, references })
 *   - InvalidBasePresetError /
 *     InvalidLayoutNameError /
 *     InvalidDividerPercentagesError -> 400
 *
 * Registered in `app.ts` after the admin auth hook via
 * `registerLayoutRoutes(app, options.db)`.
 *
 * Requirements: 3.1, 3.2, 3.3, 3.4, 4.3, 7.5, 8.1, 8.2, 8.4, 8.5
 */

import type { FastifyInstance } from 'fastify';
import type { DbClient } from '../../db/client.js';
import type { DividerPercentages } from './dividers.js';
import {
  createLayout,
  deleteLayout,
  getLayout,
  getLayoutReferences,
  InvalidBasePresetError,
  InvalidDividerPercentagesError,
  InvalidLayoutNameError,
  LayoutInUseError,
  LayoutNotFoundError,
  LayoutReadOnlyError,
  listLayouts,
  updateLayout,
} from './service.js';

interface CreateLayoutBody {
  name?: unknown;
  basePresetKey?: unknown;
  dividerPercentages?: unknown;
}

interface UpdateLayoutBody {
  name?: unknown;
  basePresetKey?: unknown;
  dividerPercentages?: unknown;
}

/**
 * Route-layer shape check for a `dividerPercentages` payload: it must be an
 * object carrying `columnSizes` and `rowSizes` arrays whose entries are all
 * finite numbers. Per-axis counts, minimums, and sums are the service's job
 * (via `validateDividers`); this only rejects the obviously-wrong shape with a
 * 400 before the service runs.
 */
function isDividerShape(value: unknown): value is DividerPercentages {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { columnSizes, rowSizes } = value as Record<string, unknown>;
  return isNumberArray(columnSizes) && isNumberArray(rowSizes);
}

function isNumberArray(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

/**
 * Registers the Layouts_API CRUD routes on the admin listener. All routes are
 * protected by the admin auth hook (they are not in PUBLIC_ADMIN_ROUTES).
 */
export function registerLayoutRoutes(app: FastifyInstance, db: DbClient): void {
  // ─── GET /api/layouts ───────────────────────────────────────────────────
  // Built-ins (by builtinKey) first, then customs (by ascending id).
  app.get('/api/layouts', async () => {
    return listLayouts(db);
  });

  // ─── GET /api/layouts/:id ─────────────────────────────────────────────────
  app.get<{ Params: { id: string } }>('/api/layouts/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id)) {
      return reply.code(400).send({ error: 'id must be a number' });
    }

    try {
      return await getLayout(db, id);
    } catch (error) {
      if (error instanceof LayoutNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      throw error;
    }
  });

  // ─── GET /api/layouts/:id/dashboards ───────────────────────────────────────
  // Referencing dashboards ({ id, name }[]), ascending id; [] when none.
  app.get<{ Params: { id: string } }>(
    '/api/layouts/:id/dashboards',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isFinite(id)) {
        return reply.code(400).send({ error: 'id must be a number' });
      }

      // Surface a not-found for a missing layout (consistent with the design's
      // error table) before returning references.
      try {
        await getLayout(db, id);
      } catch (error) {
        if (error instanceof LayoutNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        throw error;
      }

      return getLayoutReferences(db, id);
    },
  );

  // ─── POST /api/layouts ──────────────────────────────────────────────────── (201)
  app.post<{ Body: CreateLayoutBody }>('/api/layouts', async (request, reply) => {
    const { name, basePresetKey, dividerPercentages } = request.body ?? {};

    if (typeof name !== 'string') {
      return reply.code(400).send({ error: 'name must be a string' });
    }
    if (typeof basePresetKey !== 'string') {
      return reply.code(400).send({ error: 'basePresetKey must be a string' });
    }
    if (!isDividerShape(dividerPercentages)) {
      return reply.code(400).send({
        error: 'dividerPercentages must have numeric columnSizes and rowSizes arrays',
      });
    }

    try {
      const layout = await createLayout(db, {
        name: name.trim(),
        basePresetKey,
        dividerPercentages,
      });
      return reply.code(201).send(layout);
    } catch (error) {
      if (
        error instanceof InvalidBasePresetError ||
        error instanceof InvalidLayoutNameError ||
        error instanceof InvalidDividerPercentagesError
      ) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
  });

  // ─── PATCH /api/layouts/:id ────────────────────────────────────────────────
  app.patch<{ Params: { id: string }; Body: UpdateLayoutBody }>(
    '/api/layouts/:id',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isFinite(id)) {
        return reply.code(400).send({ error: 'id must be a number' });
      }

      const { name, basePresetKey, dividerPercentages } = request.body ?? {};

      const updates: {
        name?: string;
        basePresetKey?: string;
        dividerPercentages?: DividerPercentages;
      } = {};

      if (name !== undefined) {
        if (typeof name !== 'string') {
          return reply.code(400).send({ error: 'name must be a string' });
        }
        updates.name = name.trim();
      }
      if (basePresetKey !== undefined) {
        if (typeof basePresetKey !== 'string') {
          return reply.code(400).send({ error: 'basePresetKey must be a string' });
        }
        updates.basePresetKey = basePresetKey;
      }
      if (dividerPercentages !== undefined) {
        if (!isDividerShape(dividerPercentages)) {
          return reply.code(400).send({
            error: 'dividerPercentages must have numeric columnSizes and rowSizes arrays',
          });
        }
        updates.dividerPercentages = dividerPercentages;
      }

      try {
        return await updateLayout(db, id, updates);
      } catch (error) {
        if (error instanceof LayoutNotFoundError) {
          return reply.code(404).send({ error: error.message });
        }
        if (error instanceof LayoutReadOnlyError) {
          return reply.code(409).send({ error: error.message });
        }
        if (
          error instanceof InvalidBasePresetError ||
          error instanceof InvalidLayoutNameError ||
          error instanceof InvalidDividerPercentagesError
        ) {
          return reply.code(400).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  // ─── DELETE /api/layouts/:id ──────────────────────────────────────────────── (204)
  app.delete<{ Params: { id: string } }>('/api/layouts/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id)) {
      return reply.code(400).send({ error: 'id must be a number' });
    }

    try {
      await deleteLayout(db, id);
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof LayoutNotFoundError) {
        return reply.code(404).send({ error: error.message });
      }
      if (error instanceof LayoutReadOnlyError) {
        return reply.code(409).send({ error: error.message });
      }
      if (error instanceof LayoutInUseError) {
        return reply.code(409).send({ error: error.message, references: error.references });
      }
      throw error;
    }
  });
}
