/**
 * Stable content hashing utility for widget data (Requirements 4.3, 4.4).
 *
 * Produces a deterministic SHA-256 hash of arbitrary JSON data by canonicalizing
 * the input (sorting keys recursively) before hashing. This ensures that:
 * - Semantically equal data (same values, different key order) produces the same hash.
 * - Any meaningful data difference produces a different hash.
 *
 * This is the sole trigger for re-renders (correctness property 14).
 */

import { createHash } from 'node:crypto';

/**
 * Recursively sorts object keys to produce a canonical representation.
 * Arrays preserve their element order (since array element order is significant).
 */
function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }

  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }

  return value;
}

/**
 * Computes a stable SHA-256 hex hash for a given data value.
 * Uses canonical JSON serialization (sorted keys) to ensure deterministic output
 * regardless of property insertion order.
 */
export function computeContentHash(data: unknown): string {
  const canonical = canonicalize(data);
  const json = JSON.stringify(canonical) ?? 'undefined';
  return createHash('sha256').update(json).digest('hex');
}
