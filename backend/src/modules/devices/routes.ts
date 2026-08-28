import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import {
  createDevice,
  deleteDevice,
  getDevice,
  listDevices,
  regenerateDeviceToken,
  updateDevice,
} from './service.js';
import {
  assignDashboardToDevice,
  createScheduleEntry,
  deleteScheduleEntry,
  isValid15MinTime,
  listSchedules,
  resolveDashboardForDevice,
  ScheduleOverlapError,
  updateScheduleEntry,
} from '../scheduler/scheduleResolution.js';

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

  // Regenerate a device's token (Requirement 1.6: old token immediately invalid)
  app.post<{ Params: IdParams }>(
    '/api/devices/:id/regenerate-key',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const result = await regenerateDeviceToken(db, id);
      if (!result) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      return result;
    },
  );

  // Assign a dashboard to a device as the default (Requirement 7.1).
  // Only sets activeDashboardId — schedule entries are managed separately.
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

  // ─── Default dashboard management ───────────────────────────────────────

  // Set or clear the default dashboard for a device.
  // Body: { dashboardId: number } to set, { dashboardId: null } to clear.
  app.put<{ Params: IdParams; Body: { dashboardId?: unknown } }>(
    '/api/devices/:id/default-dashboard',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      const { dashboardId } = request.body ?? {};

      // Allow null to clear the default dashboard
      if (dashboardId === null) {
        await db
          .update(schema.devices)
          .set({ activeDashboardId: null })
          .where(eq(schema.devices.id, id));
        return { success: true, deviceId: id, dashboardId: null };
      }

      if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
        return reply.code(400).send({ error: 'dashboardId must be a positive integer or null' });
      }

      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });
      if (!dashboard) {
        return reply.code(404).send({ error: 'Dashboard not found' });
      }

      // Check compatibility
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

  // ─── Schedule entry CRUD ────────────────────────────────────────────────

  // List all schedule entries for a device, ordered by startTime.
  app.get<{ Params: IdParams }>(
    '/api/devices/:id/schedules',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      return listSchedules(db, id);
    },
  );

  // Create a schedule entry for a device.
  app.post<{
    Params: IdParams;
    Body: { dashboardId?: unknown; startTime?: unknown; endTime?: unknown };
  }>(
    '/api/devices/:id/schedules',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      const { dashboardId, startTime, endTime } = request.body ?? {};

      // Validate dashboardId
      if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
        return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
      }

      // Validate times
      if (typeof startTime !== 'string' || !isValid15MinTime(startTime)) {
        return reply.code(400).send({ error: 'startTime must be a valid HH:MM time on a 15-minute boundary' });
      }
      if (typeof endTime !== 'string' || !isValid15MinTime(endTime)) {
        return reply.code(400).send({ error: 'endTime must be a valid HH:MM time on a 15-minute boundary' });
      }
      if (startTime >= endTime) {
        return reply.code(400).send({ error: 'startTime must be before endTime' });
      }

      // Verify dashboard exists and is compatible
      const dashboard = await db.query.dashboards.findFirst({
        where: eq(schema.dashboards.id, dashboardId),
      });
      if (!dashboard) {
        return reply.code(404).send({ error: 'Dashboard not found' });
      }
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

      try {
        const entry = await createScheduleEntry(db, id, dashboardId, startTime, endTime);
        return reply.code(201).send(entry);
      } catch (err) {
        if (err instanceof ScheduleOverlapError) {
          return reply.code(409).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  // Update a schedule entry.
  app.patch<{
    Params: { id?: string; scheduleId?: string };
    Body: { dashboardId?: unknown; startTime?: unknown; endTime?: unknown };
  }>(
    '/api/devices/:id/schedules/:scheduleId',
    async (request, reply) => {
      const deviceId = Number(request.params.id);
      const scheduleId = Number(request.params.scheduleId);
      if (!Number.isInteger(deviceId) || deviceId <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }
      if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
        return reply.code(400).send({ error: 'Invalid schedule id' });
      }

      const device = await getDevice(db, deviceId);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      // Verify the schedule entry exists and belongs to this device
      const existing = await db.query.schedules.findFirst({
        where: eq(schema.schedules.id, scheduleId),
      });
      if (!existing || existing.deviceId !== deviceId) {
        return reply.code(404).send({ error: 'Schedule entry not found' });
      }

      const { dashboardId, startTime, endTime } = request.body ?? {};
      const updates: { dashboardId?: number; startTime?: string; endTime?: string } = {};

      // Validate optional fields
      if (dashboardId !== undefined) {
        if (typeof dashboardId !== 'number' || !Number.isInteger(dashboardId) || dashboardId <= 0) {
          return reply.code(400).send({ error: 'dashboardId must be a positive integer' });
        }
        // Verify dashboard exists and is compatible
        const dashboard = await db.query.dashboards.findFirst({
          where: eq(schema.dashboards.id, dashboardId),
        });
        if (!dashboard) {
          return reply.code(404).send({ error: 'Dashboard not found' });
        }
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
        updates.dashboardId = dashboardId;
      }

      if (startTime !== undefined) {
        if (typeof startTime !== 'string' || !isValid15MinTime(startTime)) {
          return reply.code(400).send({ error: 'startTime must be a valid HH:MM time on a 15-minute boundary' });
        }
        updates.startTime = startTime;
      }

      if (endTime !== undefined) {
        if (typeof endTime !== 'string' || !isValid15MinTime(endTime)) {
          return reply.code(400).send({ error: 'endTime must be a valid HH:MM time on a 15-minute boundary' });
        }
        updates.endTime = endTime;
      }

      // Validate startTime < endTime when both are provided or one is changing
      const finalStart = updates.startTime ?? existing.startTime!;
      const finalEnd = updates.endTime ?? existing.endTime!;
      if (finalStart >= finalEnd) {
        return reply.code(400).send({ error: 'startTime must be before endTime' });
      }

      try {
        const updated = await updateScheduleEntry(db, scheduleId, updates);
        if (!updated) {
          return reply.code(404).send({ error: 'Schedule entry not found' });
        }
        return updated;
      } catch (err) {
        if (err instanceof ScheduleOverlapError) {
          return reply.code(409).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  // Delete a schedule entry.
  app.delete<{ Params: { id?: string; scheduleId?: string } }>(
    '/api/devices/:id/schedules/:scheduleId',
    async (request, reply) => {
      const deviceId = Number(request.params.id);
      const scheduleId = Number(request.params.scheduleId);
      if (!Number.isInteger(deviceId) || deviceId <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }
      if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
        return reply.code(400).send({ error: 'Invalid schedule id' });
      }

      const device = await getDevice(db, deviceId);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      // Verify the schedule entry belongs to this device
      const existing = await db.query.schedules.findFirst({
        where: eq(schema.schedules.id, scheduleId),
      });
      if (!existing || existing.deviceId !== deviceId) {
        return reply.code(404).send({ error: 'Schedule entry not found' });
      }

      await deleteScheduleEntry(db, scheduleId);
      return reply.code(204).send();
    },
  );

  // ─── Current image preview (admin) ──────────────────────────────────────

  // Serves the same image a real device would receive right now, using
  // schedule resolution + render cache. Authenticated via the admin session
  // cookie (no API key needed). Used by the schedule management UI so the
  // admin can see what the device is currently displaying.
  app.get<{ Params: IdParams }>(
    '/api/devices/:id/current-image',
    async (request, reply) => {
      const id = Number(request.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return reply.code(400).send({ error: 'Invalid device id' });
      }

      const device = await getDevice(db, id);
      if (!device) {
        return reply.code(404).send({ error: 'Device not found' });
      }

      // Read user-configured timezone for schedule resolution
      const settingsRow = await db.query.settings.findFirst();
      const timezone = settingsRow?.timezone ?? 'UTC';

      const dashboardId = await resolveDashboardForDevice(
        db,
        device.id,
        device.activeDashboardId,
        undefined,
        timezone,
      );

      if (!dashboardId) {
        return reply.code(404).send({ error: 'No dashboard assigned to this device' });
      }

      const cacheRow = await db.query.renderCache.findFirst({
        where: eq(schema.renderCache.dashboardId, dashboardId),
      });

      if (!cacheRow) {
        return reply.code(404).send({ error: 'No rendered image available yet' });
      }

      return reply
        .header('Content-Type', 'image/png')
        .header('Cache-Control', 'no-cache')
        .send(cacheRow.imageData);
    },
  );
}
