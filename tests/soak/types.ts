export type RenderMode = 'lazy' | 'scheduled';
/** DA/DB/DC: default dashboards, DD: schedule alternative, DO: orphan (no device). */
export type DashKey = 'DA' | 'DB' | 'DC' | 'DD' | 'DO';
export type DefaultDashKey = 'DA' | 'DB' | 'DC';
export type ScreenType = 'epaper' | 'eink' | 'oled' | 'lcd';
export type ColorModel = '1bit-mono' | 'gray-4' | 'gray-16' | '7-color' | 'full-color';
export type ConversionAlgorithm =
  | 'none'
  | 'threshold'
  | 'dither'
  | 'grayscale4'
  | 'dither4'
  | 'grayscale16'
  | 'dither16'
  | 'palette7';
export type ImageFormat = 'png' | 'jpeg' | 'bmp24' | 'bmp8';

/** A kind of physical panel the fleet is built from. */
export interface Profile {
  id: string;
  label: string;
  screenType: ScreenType;
  width: number;
  height: number;
  orientation: 'landscape' | 'portrait';
  colorModel: ColorModel;
  conversionAlgorithm: ConversionAlgorithm;
  imageFormat: ImageFormat;
  conversionThreshold?: number;
  /** JPEG quality 1-100 (jpeg only); the app default 80 when omitted. */
  jpegQuality?: number;
}

export interface DeviceSpec {
  key: string;
  mode: RenderMode;
  /** Device `minRenderIntervalSeconds`. */
  floorSeconds: number;
  /** Nominal mean seconds between polls (exact for regular devices, a mean for chaotic ones). */
  pollSeconds: number;
  dashboardKey: DefaultDashKey;
  /** Send If-None-Match with the last ETag (like an efficient firmware). */
  conditional: boolean;
  profile: Profile;
  /** Irregular request cadence plus a schedule that switches its dashboard mid-run. */
  chaotic: boolean;
  /** Delay before the device's first request, ms. */
  startOffsetMs: number;
  /** Per-device PRNG seed (request cadence stays reproducible). */
  seed: number;
  /** Schedule shape for chaotic devices: alternative dashboard from the boundary, or until it. */
  schedulePattern?: 'enter' | 'leave';
}

/** The active dashboard of a device changes to `toKey` at epoch ms `t`. */
export interface ScheduleSwitch {
  t: number;
  toKey: DashKey;
}

export interface DeviceRuntime extends DeviceSpec {
  id: number;
  token: string;
  /** Page-0 default dashboard id. */
  dashboardId: number;
  /** Schedule alternative (chaotic devices only). */
  altKey?: DashKey;
  altDashboardId?: number;
  /** Which dashboard is active when the run starts. */
  initialKey: DashKey;
  /** Switches the schedule is expected to cause (epoch ms). */
  switches: ScheduleSwitch[];
  /** Human readable schedule window, e.g. "17:15-17:30". */
  scheduleWindow?: string;
  /** Planned request times, ms from the start of the run (static for a given seed). */
  plan: number[];
}

export type RequestKind = 'poll' | 'burst' | 'probe-bad-token' | 'probe-bad-page';

/** Result of validating a served image against the device profile. */
export interface ImageCheck {
  ok: boolean;
  problems: string[];
  summary: string;
  /** Distinct gray levels / colors found (capped). */
  levels: number;
}

export interface RequestRecord {
  deviceKey: string;
  kind: RequestKind;
  /** Request start, epoch ms. */
  t: number;
  /** When the request was planned to start, epoch ms (polls only). */
  plannedT?: number;
  /** Set for the first 200 response of each distinct ETag per device. */
  image?: ImageCheck;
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
  /** first: row appeared · full: generated_at moved · check: only checked_at moved · stale: row went behind the current dashboard revision (an edit bumped it) */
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
  /** Dashboard whose caches the action marked stale. */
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
