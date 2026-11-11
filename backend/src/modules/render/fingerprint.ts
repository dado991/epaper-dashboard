/**
 * Render_Fingerprint (Requirements 6.2, 6.3, 6.4; Correctness Property 7).
 *
 * A fingerprint is a stable sha256 hex digest over everything that determines a
 * dashboard's rendered-and-converted output for a given device: the render
 * version, the fully-resolved snapshot (layout geometry, box styles, document
 * language and every slot's index/type/config/data) and the device render
 * profile (colour model, conversion algorithm + threshold, image format,
 * resolution, orientation).
 *
 * The digest is taken over a key-sorted JSON serialisation ({@link stableStringify}),
 * so it is invariant under object key ordering: two snapshots that differ only
 * in the order their keys happen to be enumerated produce the same fingerprint
 * (Req 6.2, Property 7). It changes if and only if one of the fingerprinted
 * inputs changes.
 *
 * When a non-stale cache row's stored fingerprint equals a freshly computed one,
 * the renderer skips the screenshot entirely and preserves the cached image,
 * ETag (`data_hash`) and `generated_at` (Req 6.3). Otherwise it performs a full
 * render (Req 6.4).
 */

import { createHash } from 'node:crypto';
import type { DeviceRenderProfile } from './pipeline.js';
import type { RenderSnapshot } from './renderSnapshot.js';
import { RENDER_VERSION } from './templateEngine.js';

/**
 * Serialises a value to JSON with object keys sorted recursively, so the output
 * is invariant under key insertion order. Arrays keep their order (order is
 * meaningful); plain objects have their keys sorted lexicographically at every
 * depth. Primitives and `null` serialise as normal JSON. `undefined` values and
 * function/symbol-valued properties are dropped, matching `JSON.stringify`
 * semantics, so two inputs that differ only in such members hash identically.
 *
 * This is a small local helper (not a general-purpose canonical JSON library):
 * it assumes the fingerprint inputs are plain JSON-serialisable data, which the
 * snapshot and device profile are.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

/** Recursively returns a copy of `value` with all plain-object keys sorted. */
function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const member = source[key];
      // Mirror JSON.stringify: drop undefined-valued properties entirely so
      // they don't influence the fingerprint.
      if (member === undefined) continue;
      sorted[key] = sortValue(member);
    }
    return sorted;
  }
  return value;
}

/**
 * The exact device-profile fields folded into the fingerprint. Resolution and
 * orientation are included because they change the rendered output; `colorModel`
 * is informational on the profile but still part of the device's identity for a
 * render, so a profile change always re-renders.
 */
function fingerprintProfile(profile: DeviceRenderProfile) {
  return {
    colorModel: profile.colorModel,
    conversionAlgorithm: profile.conversionAlgorithm,
    conversionThreshold: profile.conversionThreshold,
    imageFormat: profile.imageFormat,
    jpegQuality: profile.jpegQuality,
    resolutionWidth: profile.resolutionWidth,
    resolutionHeight: profile.resolutionHeight,
    orientation: profile.orientation,
  };
}

/**
 * Computes the Render_Fingerprint for a snapshot + device profile.
 *
 * The digest covers exactly the data already in the {@link RenderSnapshot}
 * (layout geometry, box styles, document language, and each slot's index, type,
 * config and data) plus the device render profile and the {@link RENDER_VERSION}.
 * The fingerprint changes iff any of those inputs change (Req 6.2) and is
 * invariant under key ordering (Property 7) because the inputs are serialised
 * via {@link stableStringify}.
 *
 * @param snapshot - The fully-resolved render snapshot.
 * @param deviceProfile - The device's render profile for this render.
 * @returns A sha256 hex digest of the fingerprinted inputs.
 */
export function computeRenderFingerprint(
  snapshot: RenderSnapshot,
  deviceProfile: DeviceRenderProfile,
): string {
  const payload = {
    renderVersion: RENDER_VERSION,
    layout: snapshot.layout,
    boxStyles: snapshot.box,
    language: snapshot.language,
    slots: snapshot.slots.map((slot) => ({
      index: slot.slotIndex,
      type: slot.widgetType,
      config: slot.config,
      data: slot.data,
    })),
    deviceProfile: fingerprintProfile(deviceProfile),
  };

  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}
