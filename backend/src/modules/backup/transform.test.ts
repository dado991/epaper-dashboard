import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CURRENT_BACKUP_FORMAT_VERSION,
  type LegacyDashboardRowV1,
  type LogicalData,
} from './format.js';
import {
  MissingTransformError,
  transformToCurrent,
  type SkippedItem,
  type TransformFn,
  type TransformResult,
} from './transform.js';
import { LAYOUT_TEMPLATE_KEYS, LAYOUT_TEMPLATES } from '../dashboards/layoutTemplates.js';
import { equalShareDividers } from '../layouts/dividers.js';

// ---------------------------------------------------------------------------
// Transform registry tests.
//
// The transform chain brings a backup's LogicalData forward from the version it
// was written at to CURRENT_BACKUP_FORMAT_VERSION by composing pure n -> n+1
// transforms, accumulating any SKIPPED rows (old-format data that cannot be
// migrated). A current-version backup passes through unchanged with no skips
// (identity). An older version with no registered path is a missing-link error.
//
// Also covers the v1 -> v2 (Flexible Layouts) transform: it synthesizes the
// built-in layouts and remaps each legacy dashboard's `layoutTemplate` to the
// matching built-in `layoutId`; a dashboard whose template matches no base
// preset is skipped, cascading to its dependent rows.
// ---------------------------------------------------------------------------

/** A minimal empty LogicalData payload (all tables empty). */
function emptyData(): LogicalData {
  return {
    settings: [],
    appConfig: [],
    layouts: [],
    dashboards: [],
    widgets: [],
    devices: [],
    devicePages: [],
    dashboardWidgets: [],
    schedules: [],
    events: [],
  };
}

/** Builds a legacy (v1) dashboard row carrying `layoutTemplate` and no `layoutId`. */
function legacyDashboard(
  id: number,
  layoutTemplate: string,
  name = `Dashboard ${id}`,
): LegacyDashboardRowV1 {
  return {
    id,
    name,
    orientation: 'landscape',
    boxBorderStyle: 'none',
    boxBorderWidth: 1,
    boxBorderColor: '#000000',
    boxBackground: 'transparent',
    refreshIntervalSeconds: 10800,
    layoutTemplate,
  };
}

/**
 * Builds a v1 LogicalData payload (no `layouts`; dashboards carry
 * `layoutTemplate`). The legacy dashboards are stored under the `dashboards`
 * key — the transform reads them as LegacyDashboardRowV1, mirroring how a real
 * v1 archive is parsed before upgrade.
 */
function v1Data(legacyDashboards: LegacyDashboardRowV1[]): LogicalData {
  return {
    ...emptyData(),
    dashboards: legacyDashboards as unknown as LogicalData['dashboards'],
  };
}

/**
 * Stand-alone composition of a transform chain `fromVersion -> ... -> target`,
 * mirroring `transformToCurrent`'s fold (incl. skip accumulation) so chain
 * semantics can be proven against an arbitrary registry + target.
 */
function composeChain(
  data: LogicalData,
  fromVersion: number,
  target: number,
  registry: Record<number, TransformFn>,
): TransformResult {
  let current = data;
  const skipped: SkippedItem[] = [];
  for (let version = fromVersion; version < target; version++) {
    const transform = registry[version];
    if (!transform) throw new MissingTransformError(version);
    const result = transform(current);
    current = result.data;
    skipped.push(...result.skipped);
  }
  return { data: current, skipped };
}

describe('transformToCurrent — identity at the current version', () => {
  it('returns the same data unchanged with no skips when fromVersion is current', () => {
    const data = emptyData();
    const result = transformToCurrent(data, CURRENT_BACKUP_FORMAT_VERSION);
    expect(result.data).toBe(data);
    expect(result.skipped).toEqual([]);
  });

  it('does not mutate the input and preserves all rows for a current-version backup', () => {
    const data = emptyData();
    data.dashboards.push({ id: 1 } as LogicalData['dashboards'][number]);
    const before = JSON.parse(JSON.stringify(data)) as LogicalData;

    const result = transformToCurrent(data, CURRENT_BACKUP_FORMAT_VERSION);

    expect(result.data).toEqual(before);
    expect(data).toEqual(before);
  });
});

describe('transformToCurrent — missing link', () => {
  it('throws MissingTransformError for a version below 1', () => {
    expect(() => transformToCurrent(emptyData(), 0)).toThrow(MissingTransformError);
  });

  it('surfaces the specific missing step on the error', () => {
    try {
      transformToCurrent(emptyData(), 0);
      expect.unreachable('expected a MissingTransformError');
    } catch (err) {
      expect(err).toBeInstanceOf(MissingTransformError);
      expect((err as MissingTransformError).missingStep).toBe(0);
    }
  });
});

describe('transform chain composition', () => {
  it('composes a stubbed transform to reach the target', () => {
    const tagged: TransformFn = (d) => ({
      data: {
        ...d,
        appConfig: [{ key: 'transformed', value: 'yes' } as LogicalData['appConfig'][number]],
      },
      skipped: [],
    });
    const registry: Record<number, TransformFn> = { 0: tagged };

    const result = composeChain(emptyData(), 0, 1, registry);

    expect(result.data.appConfig).toEqual([{ key: 'transformed', value: 'yes' }]);
    expect(result.skipped).toEqual([]);
  });

  it('applies each step in order and accumulates skips across a multi-step chain', () => {
    const appendStep =
      (n: number): TransformFn =>
      (d) => ({
        data: {
          ...d,
          appConfig: [
            ...d.appConfig,
            { key: `step-${n}`, value: String(n) } as LogicalData['appConfig'][number],
          ],
        },
        skipped: [{ entity: 'appConfig', id: n, label: `step ${n}`, reason: 'demo' }],
      });
    const registry: Record<number, TransformFn> = { 1: appendStep(1), 2: appendStep(2) };

    const result = composeChain(emptyData(), 1, 3, registry);

    expect(result.data.appConfig.map((c) => c.key)).toEqual(['step-1', 'step-2']);
    expect(result.skipped.map((s) => s.id)).toEqual([1, 2]);
  });

  it('throws MissingTransformError at the first gap in the chain', () => {
    const registry: Record<number, TransformFn> = { 1: (d) => ({ data: d, skipped: [] }) };
    expect(() => composeChain(emptyData(), 1, 3, registry)).toThrow(MissingTransformError);
    try {
      composeChain(emptyData(), 1, 3, registry);
    } catch (err) {
      expect((err as MissingTransformError).missingStep).toBe(2);
    }
  });

  it('property: a complete chain of pure transforms never mutates the input', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 6 }), fc.integer({ min: 1, max: 6 }), (from, span) => {
        const target = from + span;
        const registry: Record<number, TransformFn> = {};
        for (let v = from; v < target; v++) registry[v] = (d) => ({ data: { ...d }, skipped: [] });

        const data = emptyData();
        const before = JSON.parse(JSON.stringify(data)) as LogicalData;
        const result = composeChain(data, from, target, registry);

        expect(data).toEqual(before);
        expect(result.data).toEqual(before);
      }),
    );
  });

  it('property: a chain with any gap throws MissingTransformError', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 2, max: 6 }), (from, span) => {
        const target = from + span;
        const gapAt = from + Math.floor(span / 2);
        const registry: Record<number, TransformFn> = {};
        for (let v = from; v < target; v++) {
          if (v !== gapAt) registry[v] = (d) => ({ data: d, skipped: [] });
        }
        expect(() => composeChain(emptyData(), from, target, registry)).toThrow(
          MissingTransformError,
        );
      }),
    );
  });
});

describe('v1 -> v2 transform (Flexible Layouts)', () => {
  it('synthesizes one read-only built-in per base preset with equal-share dividers', () => {
    const result = transformToCurrent(v1Data([]), 1);

    expect(result.data.layouts).toHaveLength(LAYOUT_TEMPLATE_KEYS.length);
    const byKey = new Map(result.data.layouts.map((l) => [l.builtinKey, l]));
    for (const key of LAYOUT_TEMPLATE_KEYS) {
      const row = byKey.get(key);
      expect(row, `missing built-in for ${key}`).toBeDefined();
      expect(row!.readOnly).toBe(1);
      expect(row!.basePresetKey).toBe(key);
      expect(row!.name).toBe(LAYOUT_TEMPLATES[key].label);
      expect(JSON.parse(row!.dividerPercentages)).toEqual(equalShareDividers(key));
    }
    // Deterministic ids: 1..N by sorted preset key, pairwise distinct.
    const ids = result.data.layouts.map((l) => l.id).sort((a, b) => a - b);
    expect(ids).toEqual(result.data.layouts.map((_, i) => i + 1));
    expect(result.skipped).toEqual([]);
  });

  it('remaps each legacy dashboard layoutTemplate to the matching built-in layoutId', () => {
    const data = v1Data([
      legacyDashboard(1, 'single', 'A'),
      legacyDashboard(2, '2x1', 'B'),
      legacyDashboard(5, '1large2small', 'C'),
    ]);

    const result = transformToCurrent(data, 1);

    expect(result.skipped).toEqual([]);
    const idByKey = new Map(result.data.layouts.map((l) => [l.builtinKey, l.id]));
    const byId = new Map(result.data.dashboards.map((d) => [d.id, d]));
    expect(byId.get(1)!.layoutId).toBe(idByKey.get('single'));
    expect(byId.get(2)!.layoutId).toBe(idByKey.get('2x1'));
    expect(byId.get(5)!.layoutId).toBe(idByKey.get('1large2small'));
    // The legacy `layoutTemplate` field is gone from the upgraded rows.
    for (const d of result.data.dashboards) {
      expect('layoutTemplate' in d).toBe(false);
    }
    // Referential integrity: every dashboard's layoutId resolves to a layout.
    const layoutIds = new Set(result.data.layouts.map((l) => l.id));
    for (const d of result.data.dashboards) {
      expect(layoutIds.has(d.layoutId as number)).toBe(true);
    }
  });

  it('skips a dashboard whose layoutTemplate matches no base preset, cascading to dependents', () => {
    const data: LogicalData = {
      ...v1Data([legacyDashboard(1, 'single', 'Keep'), legacyDashboard(2, 'bogus-preset', 'Drop')]),
      dashboardWidgets: [
        { dashboardId: 1, widgetId: 10, slotIndex: 0 },
        { dashboardId: 2, widgetId: 11, slotIndex: 0 },
      ] as LogicalData['dashboardWidgets'],
      devicePages: [
        { id: 100, deviceId: 50, pageOrder: 0, defaultDashboardId: 2 },
      ] as LogicalData['devicePages'],
      schedules: [
        {
          id: 200,
          pageId: 100,
          dashboardId: 2,
          daysOfWeek: null,
          startTime: null,
          endTime: null,
          priority: 0,
          isActive: 1,
        },
      ] as unknown as LogicalData['schedules'],
    };

    const result = transformToCurrent(data, 1);

    // The mappable dashboard survives; the unmappable one is dropped.
    expect(result.data.dashboards.map((d) => d.id)).toEqual([1]);
    // Its dependents are cascaded out so the upgraded data stays consistent.
    expect(result.data.dashboardWidgets.map((dw) => dw.dashboardId)).toEqual([1]);
    expect(result.data.devicePages).toHaveLength(0);
    expect(result.data.schedules).toHaveLength(0);

    // The skip report names the dashboard + its cascaded dependents.
    const entities = result.skipped.map((s) => s.entity).sort();
    expect(entities).toEqual(['dashboardWidgets', 'dashboards', 'devicePages', 'schedules'].sort());
    const dashSkip = result.skipped.find((s) => s.entity === 'dashboards');
    expect(dashSkip!.id).toBe(2);
    expect(dashSkip!.reason).toContain('bogus-preset');
  });

  it('does not mutate the input payload', () => {
    const data = v1Data([legacyDashboard(1, 'single')]);
    const before = JSON.parse(JSON.stringify(data)) as LogicalData;
    transformToCurrent(data, 1);
    expect(data).toEqual(before);
  });
});
