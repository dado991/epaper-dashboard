import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSchemaMarker } from './schemaMarker.js';

describe('readSchemaMarker', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'epaper-journal-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeJournal(contents: unknown): string {
    const file = path.join(dir, '_journal.json');
    writeFileSync(file, JSON.stringify(contents));
    return file;
  }

  it('returns the tag of the highest-idx entry', async () => {
    const file = writeJournal({
      entries: [
        { idx: 0, tag: '0000_first' },
        { idx: 1, tag: '0001_second' },
        { idx: 2, tag: '0002_third' },
      ],
    });
    expect(await readSchemaMarker(file)).toBe('0002_third');
  });

  it('reads the real backend journal (last applied migration)', async () => {
    // The default path resolves against this module; the newest migration tag
    // is whatever the repo currently has. Just assert it is a non-empty string
    // following the Drizzle NNNN_name convention.
    const marker = await readSchemaMarker();
    expect(marker).toMatch(/^\d{4}_/);
  });

  it('throws when the journal has no entries', async () => {
    const file = writeJournal({ entries: [] });
    await expect(readSchemaMarker(file)).rejects.toThrow(/no entries/);
  });

  it('rejects a missing journal file', async () => {
    await expect(readSchemaMarker(path.join(dir, 'nope.json'))).rejects.toThrow();
  });
});
