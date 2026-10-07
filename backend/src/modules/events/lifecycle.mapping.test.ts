import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';

import * as schema from '../../db/schema.js';
import { createTestDb } from '../../db/testHelpers.js';
import {
  createDevice,
  updateDevice,
  deleteDevice,
  regenerateDeviceToken,
} from '../devices/service.js';
import {
  createDashboard,
  updateDashboard,
  deleteDashboard,
} from '../dashboards/service.js';
import { createWidget, updateWidget, deleteWidget } from '../widgets/service.js';
import type { DbClient } from '../../db/client.js';
import type { EventType } from './eventTypes.js';

/**
 * Feature: event-tracing, Property 7: For any create/update/delete of a device,
 * dashboard, or widget (device creation records device-created), and any device
 * token refresh, exactly one Trace_Event is recorded whose type is the mapped
 * type and whose entity reference is set to the acting entity's id.
 *
 * Validates: Requirements 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 5.1
 *
 * The instrumented services fire-and-forget via `recordEvent` (setImmediate +
 * async insert), so after invoking a service function we poll the events table
 * until the expected row appears (with a timeout) before asserting.
 *
 * For update/delete/token-refresh operations the entity must first be created —
 * and creation itself records a create event. To scope the assertion to the
 * operation under test we clear the events table AFTER the setup create (and
 * after flushing its event) and BEFORE the operation, then assert exactly one
 * event exists afterward with the mapped type and the correct entity-ref column.
 */
describe('lifecycle + token-refresh event mapping (Property 7)', () => {
  const ctx = { cleanup: (): void => {} };

  afterEach(() => {
    ctx.cleanup();
  });

  function makeDb(): DbClient {
    const created = createTestDb();
    ctx.cleanup = created.cleanup;
    return created.db;
  }

  /**
   * Waits for the fire-and-forget recorder to flush: drains the setImmediate
   * queue and gives the async insert time to complete.
   */
  async function flush(): Promise<void> {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 5));
  }

  /** Which entity-ref column an event of a given kind is expected to populate. */
  type EntityRefColumn = 'deviceId' | 'dashboardId' | 'widgetId';

  interface EventRow {
    eventType: string;
    deviceId: number | null;
    dashboardId: number | null;
    widgetId: number | null;
  }

  /**
   * Polls the events table until at least one row exists (or a short timeout),
   * then returns all rows. Used after clearing + performing the operation so we
   * capture exactly the events produced by the operation under test.
   */
  async function waitForEvents(db: DbClient): Promise<EventRow[]> {
    const deadline = Date.now() + 500;
    for (;;) {
      const rows = await db
        .select({
          eventType: schema.events.eventType,
          deviceId: schema.events.deviceId,
          dashboardId: schema.events.dashboardId,
          widgetId: schema.events.widgetId,
        })
        .from(schema.events);
      if (rows.length > 0 || Date.now() > deadline) {
        return rows;
      }
      await flush();
    }
  }

  /**
   * Asserts that exactly one event was recorded with the expected type and that
   * the expected entity-ref column equals `entityId` while the other two ref
   * columns are null.
   */
  function assertSingleMappedEvent(
    rows: EventRow[],
    expectedType: EventType,
    refColumn: EntityRefColumn,
    entityId: number,
  ): void {
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.eventType).toBe(expectedType);
    expect(row[refColumn]).toBe(entityId);
    const otherColumns: EntityRefColumn[] = (
      ['deviceId', 'dashboardId', 'widgetId'] as EntityRefColumn[]
    ).filter((c) => c !== refColumn);
    for (const c of otherColumns) {
      expect(row[c]).toBeNull();
    }
  }

  /** Clears all recorded events so the next assertion is scoped to the operation. */
  async function clearEvents(db: DbClient): Promise<void> {
    await db.delete(schema.events);
  }

  // ── Entity kinds and their operations ────────────────────────────────────

  const entityKinds = ['device', 'dashboard', 'widget'] as const;
  type EntityKind = (typeof entityKinds)[number];

  // Operations available per kind. Device additionally supports token-refresh.
  const operationsByKind: Record<EntityKind, readonly string[]> = {
    device: ['create', 'update', 'delete', 'token-refresh'],
    dashboard: ['create', 'update', 'delete'],
    widget: ['create', 'update', 'delete'],
  };

  // Mapped event type per (kind, operation).
  const mappedType: Record<string, EventType> = {
    'device:create': 'device-created',
    'device:update': 'device-updated',
    'device:delete': 'device-deleted',
    'device:token-refresh': 'device-token-refreshed',
    'dashboard:create': 'dashboard-created',
    'dashboard:update': 'dashboard-updated',
    'dashboard:delete': 'dashboard-deleted',
    'widget:create': 'widget-created',
    'widget:update': 'widget-updated',
    'widget:delete': 'widget-deleted',
  };

  const refColumnForKind: Record<EntityKind, EntityRefColumn> = {
    device: 'deviceId',
    dashboard: 'dashboardId',
    widget: 'widgetId',
  };

  // ── Entity creation helpers (return the new entity id) ───────────────────

  async function createEntity(db: DbClient, kind: EntityKind, name: string): Promise<number> {
    if (kind === 'device') {
      const d = await createDevice(db, {
        name,
        resolutionWidth: 800,
        resolutionHeight: 480,
        orientation: 'landscape',
        colorModel: '1bit-mono',
        conversionAlgorithm: 'threshold',
      });
      return d.id;
    }
    if (kind === 'dashboard') {
      const singleLayout = await db.query.layouts.findFirst({
        where: (l, { eq }) => eq(l.builtinKey, 'single'),
      });
      const d = await createDashboard(db, {
        name,
        layoutId: singleLayout!.id,
        orientation: 'landscape',
      });
      return d.id;
    }
    const w = await createWidget(db, { name, type: 'static_text', config: {} });
    return w.id;
  }

  // ── Operation runners (assume the entity already exists for non-create) ──

  async function runOperation(
    db: DbClient,
    kind: EntityKind,
    operation: string,
    entityId: number,
    newName: string,
  ): Promise<void> {
    switch (`${kind}:${operation}`) {
      case 'device:update':
        await updateDevice(db, entityId, { name: newName });
        return;
      case 'device:delete':
        await deleteDevice(db, entityId);
        return;
      case 'device:token-refresh':
        await regenerateDeviceToken(db, entityId);
        return;
      case 'dashboard:update':
        await updateDashboard(db, entityId, { name: newName });
        return;
      case 'dashboard:delete':
        await deleteDashboard(db, entityId);
        return;
      case 'widget:update':
        await updateWidget(db, entityId, { name: newName });
        return;
      case 'widget:delete':
        await deleteWidget(db, entityId);
        return;
      default:
        throw new Error(`Unsupported operation: ${kind}:${operation}`);
    }
  }

  // An arbitrary (kind, operation) pair drawn from the supported combinations.
  const kindOperationArb: fc.Arbitrary<{ kind: EntityKind; operation: string }> = fc
    .constantFrom(...entityKinds)
    .chain((kind) =>
      fc
        .constantFrom(...operationsByKind[kind])
        .map((operation) => ({ kind, operation })),
    );

  it('records exactly one mapped event with the acting entity id for every operation', async () => {
    const db = makeDb();

    await fc.assert(
      fc.asyncProperty(
        kindOperationArb,
        fc.string({ minLength: 1, maxLength: 20 }),
        async ({ kind, operation }, name) => {
          const refColumn = refColumnForKind[kind];
          const expectedType = mappedType[`${kind}:${operation}`]!;

          if (operation === 'create') {
            // Scope to just this create: clear any prior events first.
            await clearEvents(db);
            const entityId = await createEntity(db, kind, `${name}-create`);
            const rows = await waitForEvents(db);
            assertSingleMappedEvent(rows, expectedType, refColumn, entityId);
            await clearEvents(db);
            return;
          }

          // update / delete / token-refresh: create the entity first (which
          // itself records a create event), flush it, then clear so the
          // assertion is scoped to the operation under test.
          const entityId = await createEntity(db, kind, `${name}-setup`);
          await flush();
          await clearEvents(db);

          await runOperation(db, kind, operation, entityId, `${name}-op`);
          const rows = await waitForEvents(db);
          assertSingleMappedEvent(rows, expectedType, refColumn, entityId);

          await clearEvents(db);
        },
      ),
      { numRuns: 100 },
    );
  });
});
