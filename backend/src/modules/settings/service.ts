import { eq } from 'drizzle-orm';
import type { DbClient } from '../../db/client.js';
import * as schema from '../../db/schema.js';
import { hashPassword, verifyPassword } from './passwordHash.js';

/** Minimum password length, shared with first-run setup. */
export const MIN_PASSWORD_LENGTH = 8;

export type UnitSystem = 'metric' | 'imperial';

export type Language = 'en' | 'it';
export type Locale = 'en' | 'it';

export type Theme = 'light' | 'dark';

/** Supported `language` values, shared between service and route validation. */
export const SUPPORTED_LANGUAGES = new Set<Language>(['en', 'it']);
/** Supported `locale` values, shared between service and route validation. */
export const SUPPORTED_LOCALES = new Set<Locale>(['en', 'it']);
/** Supported `theme` values, shared between service and route validation. */
export const SUPPORTED_THEMES = new Set<Theme>(['light', 'dark']);

/** The non-secret projection of the single settings row. */
export interface SettingsView {
  timezone: string;
  unitSystem: UnitSystem;
  language: Language;
  locale: Locale;
  theme: Theme;
  eventRetentionHours: number;
}

/** A partial update to the settings row; only present keys are written. */
export interface SettingsUpdate {
  timezone?: string;
  unitSystem?: UnitSystem;
  language?: Language;
  locale?: Locale;
  theme?: Theme;
  eventRetentionHours?: number;
}

export interface SetupInput {
  username: string;
  password: string;
  timezone: string;
  unitSystem: UnitSystem;
  /** Widget-content language; defaults to 'en' when omitted. */
  language?: Language;
  /** Widget date/number formatting locale; defaults to 'en' when omitted. */
  locale?: Locale;
}

/** A partial credentials update; only present keys are written. */
export interface CredentialsUpdate {
  username?: string;
  password?: string;
}

/** Non-secret result of a credentials update. Never includes a hash. */
export interface CredentialsResult {
  username: string;
}

export class SetupAlreadyCompleteError extends Error {
  constructor() {
    super('Setup has already been completed.');
    this.name = 'SetupAlreadyCompleteError';
  }
}

/** Raised when a credentials update is attempted before first-run setup. */
export class SettingsNotInitializedError extends Error {
  constructor() {
    super('Settings have not been initialized.');
    this.name = 'SettingsNotInitializedError';
  }
}

/**
 * Returns whether first-run setup has been completed, i.e. the single
 * `settings` row exists AND carries admin credentials (Requirement 9.1, 9.2).
 *
 * The credential check (non-empty `adminPasswordHash`) matters after a RESTORE:
 * a backup never carries the admin password hash (it is cleared on export), so
 * the restored row exists but has an empty hash. Treating that as
 * "setup incomplete" lets the first-run wizard run again to recreate admin
 * credentials — exactly the intended restore behavior — while the restored
 * timezone / units / language / theme are preserved on the row.
 */
export async function isSetupComplete(db: DbClient): Promise<boolean> {
  const existing = await db.query.settings.findFirst();
  return existing !== undefined && existing.adminPasswordHash.length > 0;
}

/**
 * Runs first-run setup: hashes the password and persists the admin credentials
 * on the single `settings` row. Two cases:
 *
 *   - **Fresh install** (no row) → INSERT the full row with the supplied
 *     timezone / units / language / locale.
 *   - **Post-restore** (row exists but has no admin credentials) → UPDATE just
 *     the credential fields, preserving the restored settings. The restore
 *     deliberately leaves the row credential-less so setup can recreate them.
 *
 * Throws `SetupAlreadyCompleteError` (HTTP 409) only when the row already has
 * admin credentials — a genuine "already set up" state — without mutating
 * anything (Requirement 9.2, correctness property 4).
 */
export async function completeSetup(
  db: DbClient,
  input: SetupInput,
): Promise<{ id: number; username: string }> {
  const existing = await db.query.settings.findFirst();
  if (existing !== undefined && existing.adminPasswordHash.length > 0) {
    throw new SetupAlreadyCompleteError();
  }

  const passwordHash = await hashPassword(input.password);

  // Post-restore: a credential-less row exists — set credentials in place,
  // keeping the restored settings fields.
  if (existing !== undefined) {
    const [updated] = await db
      .update(schema.settings)
      .set({ adminUsername: input.username, adminPasswordHash: passwordHash })
      .where(eq(schema.settings.id, existing.id))
      .returning();
    if (!updated) {
      throw new SetupAlreadyCompleteError();
    }
    return { id: updated.id, username: updated.adminUsername };
  }

  try {
    const [inserted] = await db
      .insert(schema.settings)
      .values({
        id: 1,
        adminUsername: input.username,
        adminPasswordHash: passwordHash,
        timezone: input.timezone,
        unitSystem: input.unitSystem,
        language: input.language ?? 'en',
        locale: input.locale ?? 'en',
      })
      .returning();
    if (!inserted) {
      throw new SetupAlreadyCompleteError();
    }
    return { id: inserted.id, username: inserted.adminUsername };
  } catch (error) {
    // A concurrent request may have inserted the row between the check above
    // and this insert; the DB's primary key / CHECK constraint
    // (settings.id = 1) rejects the second insert. Surface that as the same
    // 409 condition rather than a generic 500.
    if (await isSetupComplete(db)) {
      throw new SetupAlreadyCompleteError();
    }
    throw error;
  }
}

/**
 * Verifies a username/password pair against the stored `settings` row.
 * Returns `true` only when a settings row exists, the username matches, and
 * the password verifies against the stored argon2 hash.
 */
export async function verifyCredentials(
  db: DbClient,
  username: string,
  password: string,
): Promise<boolean> {
  const row = await db.query.settings.findFirst({
    where: eq(schema.settings.adminUsername, username),
  });
  if (!row) {
    // Still run a hash verification against a dummy value so the response
    // timing doesn't reveal whether the username matched (defense in depth;
    // not a hard requirement, but cheap to do).
    await verifyPassword(
      '$argon2id$v=19$m=65536,t=3,p=4$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      password,
    );
    return false;
  }
  return verifyPassword(row.adminPasswordHash, password);
}

/**
 * Projects a raw settings row onto the non-secret {@link SettingsView}. Casts
 * the stringly-typed columns to their narrowed union types; values are
 * guaranteed to be within the supported set because writes go through
 * validated routes / {@link updateSettings}.
 */
function toSettingsView(row: typeof schema.settings.$inferSelect): SettingsView {
  return {
    timezone: row.timezone,
    unitSystem: row.unitSystem as UnitSystem,
    language: row.language as Language,
    locale: row.locale as Locale,
    theme: row.theme as Theme,
    eventRetentionHours: row.eventRetentionHours,
  };
}

/**
 * Reads the single settings row and projects the non-secret view. Returns
 * `null` when no settings row exists yet (i.e. first-run setup not completed)
 * (Requirement 3.1).
 */
export async function getSettings(db: DbClient): Promise<SettingsView | null> {
  const row = await db.query.settings.findFirst();
  return row ? toSettingsView(row) : null;
}

/**
 * Applies a partial update to the single settings row. Only keys present in
 * `update` are written; omitted keys are left unchanged (Requirement 3.6). An
 * empty update is a no-op read. Assumes the caller (route) has already
 * validated the values (Requirement 3.2, 3.3).
 */
export async function updateSettings(
  db: DbClient,
  update: SettingsUpdate,
): Promise<SettingsView> {
  const patch: Partial<typeof schema.settings.$inferInsert> = {};
  if (update.timezone !== undefined) {
    patch.timezone = update.timezone;
  }
  if (update.unitSystem !== undefined) {
    patch.unitSystem = update.unitSystem;
  }
  if (update.language !== undefined) {
    patch.language = update.language;
  }
  if (update.locale !== undefined) {
    patch.locale = update.locale;
  }
  if (update.theme !== undefined) {
    patch.theme = update.theme;
  }
  if (update.eventRetentionHours !== undefined) {
    patch.eventRetentionHours = update.eventRetentionHours;
  }

  if (Object.keys(patch).length > 0) {
    await db.update(schema.settings).set(patch).where(eq(schema.settings.id, 1));
  }

  const row = await db.query.settings.findFirst();
  if (!row) {
    throw new Error('Settings row not found while updating settings.');
  }
  return toSettingsView(row);
}

/**
 * Applies a partial credentials update to the single settings row. Only keys
 * present in `update` are written; omitted keys are left unchanged. The
 * password is hashed via {@link hashPassword} and never stored in plaintext;
 * an empty update is a no-op that reads back the current username. Assumes the
 * caller (route) has already validated shape/policy (Requirement 5.3, 6.3).
 * Throws {@link SettingsNotInitializedError} when no settings row exists
 * (Requirement 8.3).
 */
export async function updateCredentials(
  db: DbClient,
  update: CredentialsUpdate,
): Promise<CredentialsResult> {
  const patch: Partial<typeof schema.settings.$inferInsert> = {};
  if (update.username !== undefined) {
    patch.adminUsername = update.username;
  }
  if (update.password !== undefined) {
    patch.adminPasswordHash = await hashPassword(update.password);
  }

  if (Object.keys(patch).length > 0) {
    await db.update(schema.settings).set(patch).where(eq(schema.settings.id, 1));
  }

  const row = await db.query.settings.findFirst();
  if (!row) {
    throw new SettingsNotInitializedError();
  }
  return { username: row.adminUsername };
}
