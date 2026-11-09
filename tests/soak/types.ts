export type RenderMode = 'lazy' | 'scheduled';
export type DashKey = 'DA' | 'DB' | 'DC' | 'DO';

export interface DeviceSpec {
  key: string;
  mode: RenderMode;
  /** Device `minRenderIntervalSeconds`. */
  floorSeconds: number;
  /** How often the virtual device polls GET /image. */
  pollSeconds: number;
  dashboardKey: Exclude<DashKey, 'DO'>;
  /** Send If-None-Match with the last ETag (like an efficient firmware). */
  conditional: boolean;
}

export interface DeviceRuntime extends DeviceSpec {
  id: number;
  token: string;
  dashboardId: number;
}

export type RequestKind = 'poll' | 'burst' | 'probe-bad-token' | 'probe-bad-page';

export interface RequestRecord {
  deviceKey: string;
  kind: RequestKind;
  /** Request start, epoch ms. */
  t: number;
  latencyMs: number;
  /** HTTP status, 0 on network error / timeout. */
  status: number;
  /** X-Render-Source header (null when absent). */
  source: string | null;
  bytes: number;
  etag: string | null;
  error?: string;
}

export interface CacheTransition {
  t: number;
  dashboardId: number;
  deviceId: number;
  /** first: row appeared · full: generated_at moved · check: only checked_at moved · stale: stale flag set */
  kind: 'first' | 'full' | 'check' | 'stale';
}

export interface ResourceSample {
  t: number;
  container: string;
  cpuPct: number;
  memMiB: number;
}

export interface FsSample {
  t: number;
  dbBytes: number;
  walBytes: number;
}

export interface TimelineMark {
  t: number;
  what: string;
  /** Dashboard ids whose caches the action marked stale / affected. */
  dashboardId?: number;
}

export interface TraceEvent {
  id: number;
  type: string;
  t: number;
  description: string;
  deviceId: number | null;
  dashboardId: number | null;
  widgetId: number | null;
}

export interface Assertion {
  id: string;
  title: string;
  status: 'pass' | 'fail' | 'warn' | 'skip';
  detail: string;
}
