import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { getProvider, getRegisteredTypes } from './providers/index.js';
import type { ProviderContext } from './providers/types.js';

export interface CreateWidgetInput {
  name: string;
  type: string;
  config: unknown;
  refreshIntervalSeconds?: number;
}

export interface UpdateWidgetInput {
  name?: string;
  type?: string;
  config?: unknown;
  refreshIntervalSeconds?: number;
}

export class WidgetTypeNotFoundError extends Error {
  constructor(type: string) {
    super(`Unknown widget type: ${type}. Available types: ${getRegisteredTypes().join(', ')}`);
    this.name = 'WidgetTypeNotFoundError';
  }
}

export class WidgetNotFoundError extends Error {
  constructor(id: number) {
    super(`Widget not found: ${id}`);
    this.name = 'WidgetNotFoundError';
  }
}

/**
 * Creates a new widget, validating that the type is registered in the
 * provider registry.
 */
export async function createWidget(db: DbClient, input: CreateWidgetInput) {
  if (!getProvider(input.type)) {
    throw new WidgetTypeNotFoundError(input.type);
  }

  const [inserted] = await db
    .insert(schema.widgets)
    .values({
      name: input.name,
      type: input.type,
      config: JSON.stringify(input.config ?? {}),
      refreshIntervalSeconds: input.refreshIntervalSeconds ?? 10800,
      lastFetchStatus: 'pending',
    })
    .returning();

  return formatWidget(inserted!);
}

/**
 * Lists all widgets.
 */
export async function listWidgets(db: DbClient) {
  const rows = await db.query.widgets.findMany();
  return rows.map(formatWidget);
}

/**
 * Gets a single widget by ID.
 */
export async function getWidget(db: DbClient, id: number) {
  const row = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!row) {
    throw new WidgetNotFoundError(id);
  }
  return formatWidget(row);
}

/**
 * Updates an existing widget.
 */
export async function updateWidget(db: DbClient, id: number, input: UpdateWidgetInput) {
  // Validate type if provided
  if (input.type !== undefined && !getProvider(input.type)) {
    throw new WidgetTypeNotFoundError(input.type);
  }

  const existing = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!existing) {
    throw new WidgetNotFoundError(id);
  }

  const updates: Record<string, unknown> = {};
  if (input.name !== undefined) updates.name = input.name;
  if (input.type !== undefined) updates.type = input.type;
  if (input.config !== undefined) updates.config = JSON.stringify(input.config);
  if (input.refreshIntervalSeconds !== undefined) updates.refreshIntervalSeconds = input.refreshIntervalSeconds;

  if (Object.keys(updates).length === 0) {
    return formatWidget(existing);
  }

  const [updated] = await db
    .update(schema.widgets)
    .set(updates)
    .where(eq(schema.widgets.id, id))
    .returning();

  return formatWidget(updated!);
}

/**
 * Deletes a widget by ID.
 */
export async function deleteWidget(db: DbClient, id: number) {
  const existing = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!existing) {
    throw new WidgetNotFoundError(id);
  }

  // Check for dashboard references (Requirement 8.3) - will be enforced
  // fully in Task 6 when dashboard_widgets are populated; for now just delete.
  await db.delete(schema.widgets).where(eq(schema.widgets.id, id));
}

/**
 * Runs the widget's provider `fetch` and returns the resolved data. Used by
 * the preview-data debug endpoint.
 */
export async function previewWidgetData(db: DbClient, id: number, ctx: ProviderContext) {
  const widget = await db.query.widgets.findFirst({
    where: eq(schema.widgets.id, id),
  });
  if (!widget) {
    throw new WidgetNotFoundError(id);
  }

  const provider = getProvider(widget.type);
  if (!provider) {
    throw new WidgetTypeNotFoundError(widget.type);
  }

  const config = JSON.parse(widget.config);
  const data = await provider.fetch(config, ctx);
  return data;
}

/**
 * Format a DB row into a clean API response object, parsing JSON fields.
 */
function formatWidget(row: typeof schema.widgets.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config: JSON.parse(row.config),
    refreshIntervalSeconds: row.refreshIntervalSeconds,
    lastFetchedAt: row.lastFetchedAt,
    lastDataJson: row.lastDataJson ? JSON.parse(row.lastDataJson) : null,
    lastFetchStatus: row.lastFetchStatus,
  };
}
