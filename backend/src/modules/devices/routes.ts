import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  createDevice,
  deleteDevice,
  getDevice,
  listDevices,
  regenerateApiKey,
  updateDevice,
} from './service.js';
import { assignDashboardToDevice } from '../scheduler/scheduleResolution.js';

const ORIENTATIONS = new Set(['landscape', 'portrait']);
const COLOR_MODES = new Set(['monochrome', 'color']);

interface CreateDeviceBody {
  name?: unknown;
  resolutionWidth?: unknown;
  resolutionHeight?: unknown;
  orientation?: unknown;
  colorMode?: unknown;
}

interface UpdateDeviceBody {
  name?: unknown;
  resolutionWidth?: unknown;
  resolutionHeight?: unknown;
  orientation?: unknown;
  colorMode?: unknown;
}

interface IdParams {
  id?: string;
}

/**
 * Registers device CRUD + API key regeneration routes on the admin listener.
 * All routes are protected by the auth hook (they don't appear in
 * PUBLIC_ADMIN_ROUTES). Requirements 1.1-1.6, 11.1.
 */
export function registerDeviceRoutes(app: FastifyInstance, db: DbClient): void {
  // List all devices (Requirement 1.5: plaintext key never returned)
  app.get('/api/devices', async () => {
    return listDevices(db);
  });

  // Get a single device by ID
  app.get<{ Params: IdParams }>('/api/devices/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }

    const device = await getDevice(db, id);
    if (!device) {
      return reply.code(404).send({ error: 'Device not found' });
    }

    return device;
  });

  // Create a device (Requirement 1.1, 1.2: key shown once)
  app.post<{ Body: CreateDeviceBody }>('/api/devices', async (request, reply) => {
    const { name, resolutionWidth, resolutionHeight, orientation, colorMode } =
      request.body ?? {};

    if (typeof name !== 'string' || name.trim().length === 0) {
      return reply.code(400).send({ error: 'name is required' });
    }
    if (typeof resolutionWidth !== 'number' || !Number.isInteger(resolutionWidth) || resolutionWidth <= 0) {
      return reply.code(400).send({ error: 'resolutionWidth must be a positive integer' });
    }
    if (typeof resolutionHeight !== 'number' || !Number.isInteger(resolutionHeight) || resolutionHeight <= 0) {
      return reply.code(400).send({ error: 'resolutionHeight must be a positive integer' });
    }
    if (typeof orientation !== 'string' || !ORIENTATIONS.has(orientation)) {
      return reply.code(400).send({ error: "orientation must be 'landscape' or 'portrait'" });
    }
    if (typeof colorMode !== 'string' || !COLOR_MODES.has(colorMode)) {
      return reply.code(400).send({ error: "colorMode must be 'monochrome' or 'color'" });
    }

    const device = await createDevice(db, {
      name,
      resolutionWidth,
      resolutionHeight,
      orientation: orientation as 'landscape' | 'portrait',
      colorMode: colorMode as 'monochrome' | 'color',
    });

    return reply.code(201).send(device);
  });

  // Update a device
  app.patch<{ Params: IdParams; Body: UpdateDeviceBody }>(
    '/api/devices/:id',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const { name, resolutionWidth, resolutionHeight, orientation, colorMode } =
        request.body ?? {};

      // Validate fields only if provided
      if (name !== undefined && (typeof name !== 'string' || name.trim().length === 0)) {
        return reply.code(400).send({ error: 'name must be a non-empty string' });
      }
      if (resolutionWidth !== undefined && (typeof resolutionWidth !== 'number' || !Number.isInteger(resolutionWidth) || resolutionWidth <= 0)) {
        return reply.code(400).send({ error: 'resolutionWidth must be a positive integer' });
      }
      if (resolutionHeight !== undefined && (typeof resolutionHeight !== 'number' || !Number.isInteger(resolutionHeight) || resolutionHeight <= 0)) {
        return reply.code(400).send({ error: 'resolutionHeight must be a positive integer' });
      }
      if (orientation !== undefined && (typeof orientation !== 'string' || !ORIENTATIONS.has(orientation))) {
        return reply.code(400).send({ error: "orientation must be 'landscape' or 'portrait'" });
      }
      if (colorMode !== undefined && (typeof colorMode !== 'string' || !COLOR_MODES.has(colorMode))) {
        return reply.code(400).send({ error: "colorMode must be 'monochrome' or 'color'" });
      }

      const updated = await updateDevice(db, id, {
        name: name as string | undefined,
        resolutionWidth: resolutionWidth as number | undefined,
        resolutionHeight: resolutionHeight as number | undefined,
        orientation: orientation as 'landscape' | 'portrait' | undefined,
        colorMode: colorMode as 'monochrome' | 'color' | undefined,
      });

      if (!updated) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      return updated;
    },
  );

  // Delete a device
  app.delete<{ Params: IdParams }>('/api/devices/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return reply.code(400).send({ error: 'Invalid device id' });
    }

    const deleted = await deleteDevice(db, id);
    if (!deleted) {
      return reply.code(404).send({ error: 'Device not found' });
    }

    return reply.code(204).send();
  });

  // Regenerate a device's API key (Requirement 1.6: old key immediately invalid)
  app.post<{ Params: IdParams }>(
    '/api/devices/:id/regenerate-key',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const result = await regenerateApiKey(db, id);
      if (!result) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      return result;
    },
  );

  // Assign a dashboard to a device (Requirement 7.1).
  // Creates/updates a single always-active Schedule row and sets activeDashboardId.
  app.post<{ Params: IdParams; Body: { dashboardId?: unknown } }>(
    '/api/devices/:id/assign-dashboard',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const { dashboardId } = request.body ?? {};
      if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
        return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
      }

      // Verify device exists
      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      // Verify dashboard exists
      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });
      if (!dashboard) {
        return reply.code(404).send({ error: 'Dashboard not found' });
      }

      // Check compatibility (Requirement 11.2): resolution, orientation, colorMode must match
      if (
        device.resolutionWidth !== dashboard.resolutionWidth ||
        device.resolutionHeight !== dashboard.resolutionHeight ||
        device.orientation !== dashboard.orientation ||
        device.colorMode !== dashboard.colorMode
      ) {
        return reply.code(400).send({
          error: 'Dashboard is not compatible with this device (resolution, orientation, or colorMode mismatch)',
        });
      }

      await assignDashboardToDevice(db, id, dashboardId);

      return { success: true, deviceId: id, dashboardId };
    },
  );
}
