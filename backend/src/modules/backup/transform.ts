import { CURRENT_BACKUP_FORMAT_VERSION, type LogicalData } from './format.js';

/**
 * Backup format-version transform registry.
 *
 * The backup format is **logical** and versioned by `backupFormatVersion`
 * (independent of the Drizzle schema). To keep older backups usable across
 * application upgrades, {@link transformToCurrent} brings a backup's
 * {@link LogicalData} forward from the version it was written at to
 * {@link CURRENT_BACKUP_FORMAT_VERSION} by composing a chain of
 * {@link TransformFn}s, one per version step `n -> n+1`.
 *
 * Each Format_Transform is **pure**: it derives a new {@link LogicalData} from
 * its input and never mutates live data, the input value, the database, or the
 * filesystem (Req 7.3). At v1 the registry is empty, so a current-version
 * backup is returned unchanged (identity — Req 7.2). When a future format bump
 * lands, a `1 -> 2` entry is registered and the chain composes automatically
 * (Req 7.1).
 *
 * A declared older version with no registered path to the current version is a
 * missing-link error (Req 7.4): {@link transformToCurrent} throws a
 * {@link MissingTransformError}, which the validator / restore orchestrator
 * consumes as a failing Validation_Result (nothing is mutated).
 */

/**
 * A pure transformation from one Backup_Format_Version to the next. Given the
 * {@link LogicalData} as read at version `n`, it returns the equivalent data at
 * version `n + 1`. It must not mutate its input (Req 7.3).
 */
export type TransformFn = (data: LogicalData) => LogicalData;

/**
 * Registry of Format_Transforms keyed by the source version: `TRANSFORMS[n]`
 * brings data from version `n` to version `n + 1`.
 *
 * Empty at v1 — there is nothing to transform forward from the current (and
 * only) version. This is the forward-compatibility extension point: when the
 * format changes, bump {@link CURRENT_BACKUP_FORMAT_VERSION} in format.ts and
 * register the matching `n -> n+1` entry here.
 */
const TRANSFORMS: Record<number, TransformFn> = {/* n -> n+1; empty at v1 */};

/**
 * Error thrown by {@link transformToCurrent} when the chain from the source
 * version to {@link CURRENT_BACKUP_FORMAT_VERSION} has no transform registered
 * for some step (a missing link — Req 7.4). The restore engine surfaces this as
 * a failing Validation_Result; no live data is mutated.
 */
export class MissingTransformError extends Error {
  /** The version step (`version -> version + 1`) that had no transform. */
  readonly missingStep: number;

  constructor(missingStep: number) {
    super(
      `No transform registered to bring backup format version ${missingStep} ` +
        `to ${missingStep + 1}; cannot reach current version ${CURRENT_BACKUP_FORMAT_VERSION}.`,
    );
    this.name = 'MissingTransformError';
    this.missingStep = missingStep;
  }
}

/**
 * Brings {@link LogicalData} written at `fromVersion` forward to
 * {@link CURRENT_BACKUP_FORMAT_VERSION} by composing the registered transform
 * chain `fromVersion -> fromVersion + 1 -> ... -> CURRENT`.
 *
 * - When `fromVersion === CURRENT_BACKUP_FORMAT_VERSION`, no transform is
 *   applied and the data is returned unchanged (identity — Req 7.2).
 * - When `fromVersion` is older, each step's transform is applied in order,
 *   each producing a fresh value (the transforms are pure — Req 7.3; the input
 *   is never mutated).
 * - When a step in the chain has no registered transform, a
 *   {@link MissingTransformError} is thrown (missing link — Req 7.4).
 *
 * `fromVersion` is expected to be a valid, understood version (validate.ts runs
 * the version-range check first); a `fromVersion` above current or below 1
 * still yields a {@link MissingTransformError} because the forward chain cannot
 * be built.
 *
 * @param data The logical data as read at `fromVersion`.
 * @param fromVersion The Backup_Format_Version the data was written at.
 * @returns The logical data at {@link CURRENT_BACKUP_FORMAT_VERSION}.
 * @throws {MissingTransformError} When the forward chain is incomplete.
 */
export function transformToCurrent(data: LogicalData, fromVersion: number): LogicalData {
  let current = data;
  for (let version = fromVersion; version < CURRENT_BACKUP_FORMAT_VERSION; version++) {
    const transform = TRANSFORMS[version];
    if (!transform) {
      throw new MissingTransformError(version);
    }
    current = transform(current);
  }
  return current;
}
