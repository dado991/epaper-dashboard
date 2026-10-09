import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../../db/testHelpers.js';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { createScheduleEntry, listSchedules } from '../scheduler/scheduleResolution.js';
import { OrientationMismatchError } from '../scheduler/scheduleResolution.js';
import {
  createDevice,
  createDevicePage,
  DashboardNotFoundError,
  deleteDevice,
  deleteDevicePage,
  DeviceNotFoundError,
  LastPageError,
  listDevicePages,
  PageNotFoundError,
  setPageDefault,
} from './service.js';
import type { Orientation } from './service.js';

/**
 * Service-level tests for the Phase 2 device-page invariants (Req 2.1.2,
 * 2.1.3, 2.2). These exercise the service functions directly (no HTTP layer)
 * so the invariants are stated as plainly as possible: page 0 is always
 * present, a page's default dashboard is never null, and the last page cannot
 * be deleted. The HTTP surface for these paths is covered in routes.test.ts.
 */

/** Inserts a dashboard fixture with the current schema (name/layoutTemplate/orientation). */
async function insertDashboard(
  db: DbClient,
  orientation: Orientation,
  name = 'Fixture Dashboard',
): Promise<number> {
  const [row] = await db.insert(schema.dashboards).values({ name, orientation }).returning();
  return row!.id;
}

/** Creates a landscape device with no pages and returns its id. */
async function createBareDevice(db: DbClient): Promise<number> {
  const device = await createDevice(db, {
    name: 'Test device',
    resolutionWidth: 800,
    resolutionHeight: 480,
    orientation: 'landscape',
  });
  return device.id;
}

describe('device pages — invariants', () => {
  let db: DbClient;
  let cleanup: () => void;

  beforeEach(() => {
    const testDb = createTestDb();
    db = testDb.db;
    cleanup = testDb.cleanup;
  });

  afterEach(() => {
    cleanup();
  });

  describe('page 0 always present (Req 2.1.2, 2.2.3)', () => {
    it('createDevice with a default dashboard seeds page 0 in one step', async () => {
      const dashboardId = await insertDashboard(db, 'landscape');
      const device = await createDevice(db, {
        name: 'Device with default',
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        defaultDashboardId: dashboardId,
      });

      const pages = await listDevicePages(db, device.id);
      expect(pages).toHaveLength(1);
      expect(pages[0]!.pageOrder).toBe(0);
      expect(pages[0]!.defaultDashboardId).toBe(dashboardId);
    });

    it('createDevice without a default dashboard leaves the device page-less', async () => {
      const id = await createBareDevice(db);
      expect(await listDevicePages(db, id)).toEqual([]);
    });

    it('setPageDefault materializes page 0 for a page-less device', async () => {
      const id = await createBareDevice(db);
      const dashboardId = await insertDashboard(db, 'landscape');

      const page = await setPageDefault(db, id, 0, dashboardId);
      expect(page.pageOrder).toBe(0);
      expect(page.defaultDashboardId).toBe(dashboardId);

      const pages = await listDevicePages(db, id);
      expect(pages).toHaveLength(1);
    });

    it('setPageDefault rejects a non-contiguous order for a missing page', async () => {
      const id = await createBareDevice(db);
      const dashboardId = await insertDashboard(db, 'landscape');
      // No page 0 exists, so order 3 is not the next contiguous order (0).
      await expect(setPageDefault(db, id, 3, dashboardId)).rejects.toBeInstanceOf(
        PageNotFoundError,
      );
    });
  });

  describe('non-null default enforced (Req 2.2)', () => {
    it('createDevicePage requires an existing dashboard (404-equivalent)', async () => {
      const id = await createBareDevice(db);
      await expect(createDevicePage(db, id, 9999)).rejects.toBeInstanceOf(DashboardNotFoundError);
    });

    it('setPageDefault requires an existing dashboard', async () => {
      const id = await createBareDevice(db);
      await expect(setPageDefault(db, id, 0, 9999)).rejects.toBeInstanceOf(DashboardNotFoundError);
    });

    it('rejects a mismatched-orientation default dashboard (Req 1.6)', async () => {
      const id = await createBareDevice(db);
      const portraitDashboardId = await insertDashboard(db, 'portrait');
      await expect(setPageDefault(db, id, 0, portraitDashboardId)).rejects.toBeInstanceOf(
        OrientationMismatchError,
      );
    });

    it("accepts a 'both'-compatible dashboard on any device (Device_Compatibility)", async () => {
      // The device is landscape; a 'both' dashboard is the orientation wildcard
      // and must be assignable regardless of the device orientation.
      const id = await createBareDevice(db);
      const [row] = await db
        .insert(schema.dashboards)
        .values({ name: 'Both-compatible', orientation: 'both' })
        .returning();
      await expect(setPageDefault(db, id, 0, row!.id)).resolves.not.toThrow();
    });

    it('every persisted page row carries a non-null defaultDashboardId', async () => {
      const dashboardId = await insertDashboard(db, 'landscape');
      const id = await createBareDevice(db);
      await createDevicePage(db, id, dashboardId);

      const rows = await db
        .select()
        .from(schema.devicePages)
        .where(eq(schema.devicePages.deviceId, id));
      for (const row of rows) {
        expect(row.defaultDashboardId).not.toBeNull();
      }
    });
  });

  describe('page ordering (Req 2.1)', () => {
    it('createDevicePage appends at the next order and list returns ordered', async () => {
      const id = await createBareDevice(db);
      const board0 = await insertDashboard(db, 'landscape', 'Board 0');
      const board1 = await insertDashboard(db, 'landscape', 'Board 1');
      const board2 = await insertDashboard(db, 'landscape', 'Board 2');

      const p0 = await createDevicePage(db, id, board0);
      const p1 = await createDevicePage(db, id, board1);
      const p2 = await createDevicePage(db, id, board2);

      expect(p0.pageOrder).toBe(0);
      expect(p1.pageOrder).toBe(1);
      expect(p2.pageOrder).toBe(2);

      const pages = await listDevicePages(db, id);
      expect(pages.map((p) => p.pageOrder)).toEqual([0, 1, 2]);
    });

    it('createDevicePage throws for a non-existent device', async () => {
      const board = await insertDashboard(db, 'landscape');
      await expect(createDevicePage(db, 9999, board)).rejects.toBeInstanceOf(DeviceNotFoundError);
    });
  });

  describe('undeletable last page (Req 2.1.3)', () => {
    it('throws LastPageError when deleting the only page', async () => {
      const id = await createBareDevice(db);
      const board = await insertDashboard(db, 'landscape');
      await createDevicePage(db, id, board);

      await expect(deleteDevicePage(db, id, 0)).rejects.toBeInstanceOf(LastPageError);
      // The page is still there.
      expect(await listDevicePages(db, id)).toHaveLength(1);
    });

    it('throws PageNotFoundError when deleting a missing page', async () => {
      const id = await createBareDevice(db);
      const board = await insertDashboard(db, 'landscape');
      await createDevicePage(db, id, board);

      await expect(deleteDevicePage(db, id, 5)).rejects.toBeInstanceOf(PageNotFoundError);
    });

    it('deletes a non-last page and re-normalizes remaining orders to 0..n-1', async () => {
      const id = await createBareDevice(db);
      const board0 = await insertDashboard(db, 'landscape', 'Board 0');
      const board1 = await insertDashboard(db, 'landscape', 'Board 1');
      const board2 = await insertDashboard(db, 'landscape', 'Board 2');
      await createDevicePage(db, id, board0);
      await createDevicePage(db, id, board1);
      await createDevicePage(db, id, board2);

      await deleteDevicePage(db, id, 1);

      const pages = await listDevicePages(db, id);
      expect(pages.map((p) => p.pageOrder)).toEqual([0, 1]);
      // board1's page was removed; board0 and board2 survive, contiguously ordered.
      expect(pages.map((p) => p.defaultDashboardId)).toEqual([board0, board2]);
    });

    it('deleting a page also deletes that page schedules', async () => {
      const id = await createBareDevice(db);
      const board0 = await insertDashboard(db, 'landscape', 'Board 0');
      const board1 = await insertDashboard(db, 'landscape', 'Board 1');
      const page0 = await createDevicePage(db, id, board0);
      const page1 = await createDevicePage(db, id, board1);

      // Attach a schedule to the page we are about to delete.
      await createScheduleEntry(db, page1.id, board1, '08:00', '12:00');
      expect(await listSchedules(db, page1.id)).toHaveLength(1);

      await deleteDevicePage(db, id, 1);

      // The deleted page's schedules are gone; page 0's remain untouched.
      expect(await listSchedules(db, page1.id)).toEqual([]);
      expect(await listDevicePages(db, id)).toHaveLength(1);
      expect((await listDevicePages(db, id))[0]!.id).toBe(page0.id);
    });
  });

  // ─── Regression: deleteDevice cascades to dependents (Bug 2) ────────────
  //
  // A device has inbound foreign keys from render_cache (deviceId),
  // device_pages (deviceId), and schedules (pageId → device_pages). With
  // foreign_keys ON (createTestDb opens the DB that way), deleting the device
  // row directly throws a FOREIGN KEY constraint error once it has any pages or
  // cached renders. deleteDevice now removes those dependents in FK-safe order
  // inside a single transaction. These cases assert the delete succeeds AND
  // leaves no orphaned rows — they fail against the pre-fix (non-cascading)
  // deleteDevice.
  describe('deleteDevice cascade (Req: FK-safe device deletion)', () => {
    /** Seeds a render_cache row for (dashboardId, deviceId) directly via the db client. */
    async function seedRenderCache(deviceId: number, dashboardId: number): Promise<void> {
      await db.insert(schema.renderCache).values({
        dashboardId,
        deviceId,
        imageData: Buffer.from([0x1, 0x2, 0x3]),
        dataHash: 'seed-hash',
        generatedAt: new Date().toISOString(),
      });
    }

    it('deletes a device with page + schedule + render_cache dependents and leaves no orphans', async () => {
      const id = await createBareDevice(db);
      const board0 = await insertDashboard(db, 'landscape', 'Board 0');
      const board1 = await insertDashboard(db, 'landscape', 'Board 1');

      // Page 0 + an appended page.
      const page0 = await createDevicePage(db, id, board0);
      await createDevicePage(db, id, board1);

      // A schedule on page 0.
      await createScheduleEntry(db, page0.id, board0, '08:00', '12:00');

      // A seeded render_cache row keyed by (dashboardId, deviceId).
      await seedRenderCache(id, board0);

      const result = await deleteDevice(db, id);
      expect(result).toBe(true);

      // The device is gone.
      const deviceRows = await db.select().from(schema.devices).where(eq(schema.devices.id, id));
      expect(deviceRows).toEqual([]);

      // No orphaned device_pages for this device.
      const pageRows = await db
        .select()
        .from(schema.devicePages)
        .where(eq(schema.devicePages.deviceId, id));
      expect(pageRows).toEqual([]);

      // No orphaned schedules for this (now-removed) page.
      const scheduleRows = await db
        .select()
        .from(schema.schedules)
        .where(eq(schema.schedules.pageId, page0.id));
      expect(scheduleRows).toEqual([]);

      // No orphaned render_cache rows for this device.
      const cacheRows = await db
        .select()
        .from(schema.renderCache)
        .where(eq(schema.renderCache.deviceId, id));
      expect(cacheRows).toEqual([]);
    });

    it('deletes a device with no dependents → true', async () => {
      const id = await createBareDevice(db);
      expect(await deleteDevice(db, id)).toBe(true);
      const rows = await db.select().from(schema.devices).where(eq(schema.devices.id, id));
      expect(rows).toEqual([]);
    });

    it('deleting a non-existent device → false', async () => {
      expect(await deleteDevice(db, 9999)).toBe(false);
    });
  });
});
