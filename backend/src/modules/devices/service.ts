import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { generateApiKey, hashApiKey, compareApiKeyHash } from './apiKey.js';

export type Orientation = 'landscape' | 'portrait';
export type ColorMode = 'monochrome' | 'color';

export interface CreateDeviceInput {
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: Orientation;
  colorMode: ColorMode;
}

export interface UpdateDeviceInput {
  name?: string;
  resolutionWidth?: number;
  resolutionHeight?: number;
  orientation?: Orientation;
  colorMode?: ColorMode;
}

/** The public device shape returned by list/get endpoints (never includes the plaintext key). */
export interface DeviceRecord {
  id: number;
  name: string;
  resolutionWidth: number;
  resolutionHeight: number;
  orientation: string;
  colorMode: string;
  activeDashboardId: number | null;
  createdAt: string;
}

/** Returned only at creation/regeneration time — includes the one-time plaintext key. */
export interface DeviceWithKey extends DeviceRecord {
  apiKey: string;
}

/**
 * Creates a new device, generates its API key, and stores only the hash.
 * Returns the device record plus the plaintext key (shown once, Requirement 1.2).
 */
export async function createDevice(
  db: DbClient,
  input: CreateDeviceInput,
): Promise<DeviceWithKey> {
  const apiKey = generateApiKey();
  const apiKeyHash = hashApiKey(apiKey);

  const [inserted] = await db
    .insert(schema.devices)
    .values({
      name: input.name,
      apiKeyHash,
      resolutionWidth: input.resolutionWidth,
      resolutionHeight: input.resolutionHeight,
      orientation: input.orientation,
      colorMode: input.colorMode,
    })
    .returning();

  if (!inserted) {
    throw new Error('Failed to insert device');
  }

  return {
    id: inserted.id,
    name: inserted.name,
    resolutionWidth: inserted.resolutionWidth,
    resolutionHeight: inserted.resolutionHeight,
    orientation: inserted.orientation,
    colorMode: inserted.colorMode,
    activeDashboardId: inserted.activeDashboardId,
    createdAt: inserted.createdAt,
    apiKey,
  };
}

/**
 * Lists all devices. Never exposes the API key hash or plaintext (Requirement 1.5).
 */
export async function listDevices(db: DbClient): Promise<DeviceRecord[]> {
  const rows = await db.select().from(schema.devices);
  return rows.map(toDeviceRecord);
}

/**
 * Gets a single device by ID. Returns null if not found.
 */
export async function getDevice(db: DbClient, id: number): Promise<DeviceRecord | null> {
  const row = await db.query.devices.findFirst({
    where: eq(schema.devices.id, id),
  });
  return row ? toDeviceRecord(row) : null;
}

/**
 * Updates a device's mutable fields. Returns the updated record or null if not found.
 */
export async function updateDevice(
  db: DbClient,
  id: number,
  input: UpdateDeviceInput,
): Promise<DeviceRecord | null> {
  const values: Record<string, unknown> = {};
  if (input.name !== undefined) values.name = input.name;
  if (input.resolutionWidth !== undefined) values.resolutionWidth = input.resolutionWidth;
  if (input.resolutionHeight !== undefined) values.resolutionHeight = input.resolutionHeight;
  if (input.orientation !== undefined) values.orientation = input.orientation;
  if (input.colorMode !== undefined) values.colorMode = input.colorMode;

  if (Object.keys(values).length === 0) {
    return getDevice(db, id);
  }

  const [updated] = await db
    .update(schema.devices)
    .set(values)
    .where(eq(schema.devices.id, id))
    .returning();

  return updated ? toDeviceRecord(updated) : null;
}

/**
 * Deletes a device by ID. Returns true if a row was deleted, false if not found.
 */
export async function deleteDevice(db: DbClient, id: number): Promise<boolean> {
  const result = await db.delete(schema.devices).where(eq(schema.devices.id, id)).returning();
  return result.length > 0;
}

/**
 * Regenerates a device's API key (Requirement 1.6). The old key is immediately
 * invalidated because the hash is overwritten. Returns the new plaintext key or
 * null if the device doesn't exist.
 */
export async function regenerateApiKey(db: DbClient, id: number): Promise<DeviceWithKey | null> {
  const existing = await db.query.devices.findFirst({
    where: eq(schema.devices.id, id),
  });
  if (!existing) return null;

  const apiKey = generateApiKey();
  const apiKeyHash = hashApiKey(apiKey);

  const [updated] = await db
    .update(schema.devices)
    .set({ apiKeyHash })
    .where(eq(schema.devices.id, id))
    .returning();

  if (!updated) return null;

  return {
    ...toDeviceRecord(updated),
    apiKey,
  };
}

/**
 * Looks up a device by its plaintext API key. Uses constant-time hash
 * comparison to prevent timing side-channels (Requirement 1.4, correctness
 * property 2). Returns the device record or null.
 *
 * Implementation note: we hash the candidate key once, then iterate all
 * device hashes using constant-time compare. For the expected scale (handful
 * of devices), a table scan is fine. If this ever needs to scale, an index
 * on apiKeyHash with a direct DB lookup (still constant-time for the single
 * compare) would be the next step.
 */
export async function findDeviceByApiKey(db: DbClient, apiKey: string): Promise<DeviceRecord | null> {
  const candidateHash = hashApiKey(apiKey);
  const allDevices = await db.select().from(schema.devices);

  for (const device of allDevices) {
    if (compareApiKeyHash(candidateHash, device.apiKeyHash)) {
      return toDeviceRecord(device);
    }
  }

  return null;
}

/** Strips the apiKeyHash from a raw DB row to produce a safe public record. */
function toDeviceRecord(row: typeof schema.devices.$inferSelect): DeviceRecord {
  return {
    id: row.id,
    name: row.name,
    resolutionWidth: row.resolutionWidth,
    resolutionHeight: row.resolutionHeight,
    orientation: row.orientation,
    colorMode: row.colorMode,
    activeDashboardId: row.activeDashboardId,
    createdAt: row.createdAt,
  };
}
