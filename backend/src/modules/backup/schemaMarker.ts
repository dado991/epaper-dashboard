import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * Reads the latest-applied Drizzle migration tag from
 * `backend/drizzle/meta/_journal.json`.
 *
 * The journal is an ordered list of migration entries; the last entry's `tag`
 * (e.g. `0011_lowly_cannonball`) is the newest migration and is recorded in the
 * backup manifest as `schemaMarker` for diagnostics. Reading it at runtime (as
 * opposed to hardcoding) keeps it correct as migrations are added.
 */

interface JournalEntry {
  idx: number;
  tag: string;
}

interface Journal {
  entries: JournalEntry[];
}

/**
 * Default journal location, resolved relative to this compiled module.
 *
 * At runtime this file lives at `dist/modules/backup/schemaMarker.js`, so the
 * repo-root `drizzle/` directory is four levels up (`../../../../drizzle`).
 * During tests (tsx/vitest) it runs from `src/modules/backup/schemaMarker.ts`,
 * where the same relative path resolves to `backend/drizzle/`.
 */
function defaultJournalPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', '..', 'drizzle', 'meta', '_journal.json');
}

/**
 * Reads the newest migration tag from the Drizzle journal.
 *
 * @param journalPath Optional override of the journal file path (used in tests).
 * @returns The last entry's `tag`.
 * @throws If the journal cannot be read/parsed or contains no entries.
 */
export async function readSchemaMarker(
  journalPath: string = defaultJournalPath(),
): Promise<string> {
  const raw = await readFile(journalPath, 'utf8');
  const journal = JSON.parse(raw) as Journal;
  const entries = journal.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error(`Drizzle journal has no entries: ${journalPath}`);
  }
  // Entries are ordered oldest-first; the newest migration is the last one.
  const last = entries.reduce((acc, cur) => (cur.idx >= acc.idx ? cur : acc), entries[0]!);
  if (typeof last.tag !== 'string' || last.tag.length === 0) {
    throw new Error(`Drizzle journal last entry has no tag: ${journalPath}`);
  }
  return last.tag;
}
