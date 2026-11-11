import { createHash } from 'node:crypto';
import type { DefaultDashKey, DeviceSpec, Profile } from './types.js';

/** Small seeded PRNG (mulberry32): the same seed always gives the same fleet and cadence. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Panel kinds, each a valid combination of screen type, color model,
 * conversion algorithm and image format. Resolutions run from a 256x128 OLED
 * to a 1872x1404 e-ink panel; formats cover png, jpeg, bmp24 and bmp8.
 */
export const PROFILES: Profile[] = [
  {
    id: 'epaper-800x480-png',
    label: 'e-paper 7.5" (reTerminal E1001)',
    screenType: 'epaper',
    width: 800,
    height: 480,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    imageFormat: 'png',
  },
  {
    id: 'epaper-296x128-bmp8',
    label: 'e-paper 2.9"',
    screenType: 'epaper',
    width: 296,
    height: 128,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'threshold',
    imageFormat: 'bmp8',
    conversionThreshold: 128,
  },
  {
    id: 'epaper-400x300-bmp24',
    label: 'e-paper 4.2"',
    screenType: 'epaper',
    width: 400,
    height: 300,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    imageFormat: 'bmp24',
  },
  {
    id: 'epaper-480x800-png',
    label: 'e-paper 7.5" portrait',
    screenType: 'epaper',
    width: 480,
    height: 800,
    orientation: 'portrait',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'dither',
    imageFormat: 'png',
  },
  {
    id: 'eink-1448x1072-png',
    label: 'e-ink 6" 16 grays',
    screenType: 'eink',
    width: 1448,
    height: 1072,
    orientation: 'landscape',
    colorModel: 'gray-16',
    conversionAlgorithm: 'dither16',
    imageFormat: 'png',
  },
  {
    id: 'eink-1404x1872-png',
    label: 'e-ink 10.3" portrait, 16 grays',
    screenType: 'eink',
    width: 1404,
    height: 1872,
    orientation: 'portrait',
    colorModel: 'gray-16',
    conversionAlgorithm: 'grayscale16',
    imageFormat: 'png',
  },
  {
    id: 'eink-400x300-bmp8',
    label: 'e-ink 4.2" 4 grays, BMP 8-bit',
    screenType: 'eink',
    width: 400,
    height: 300,
    orientation: 'landscape',
    colorModel: 'gray-4',
    conversionAlgorithm: 'dither4',
    imageFormat: 'bmp8',
  },
  {
    id: 'epaper-600x448-png',
    label: 'e-paper 5.65" 7-color',
    screenType: 'epaper',
    width: 600,
    height: 448,
    orientation: 'landscape',
    colorModel: '7-color',
    conversionAlgorithm: 'palette7',
    imageFormat: 'png',
  },
  {
    id: 'oled-256x128-bmp24',
    label: 'OLED 256x128',
    screenType: 'oled',
    width: 256,
    height: 128,
    orientation: 'landscape',
    colorModel: '1bit-mono',
    conversionAlgorithm: 'threshold',
    imageFormat: 'bmp24',
    conversionThreshold: 110,
  },
  {
    id: 'lcd-1024x600-jpeg',
    label: 'LCD 7" 1024x600',
    screenType: 'lcd',
    width: 1024,
    height: 600,
    orientation: 'landscape',
    colorModel: 'full-color',
    conversionAlgorithm: 'none',
    imageFormat: 'jpeg',
    jpegQuality: 60,
  },
  {
    id: 'lcd-1280x800-bmp8',
    label: 'LCD 10" 1280x800, BMP 8-bit (256 colors)',
    screenType: 'lcd',
    width: 1280,
    height: 800,
    orientation: 'landscape',
    colorModel: 'full-color',
    conversionAlgorithm: 'none',
    imageFormat: 'bmp8',
  },
];

const FLOORS = [30, 60, 120, 300, 600];
const POLLS = [15, 30, 45, 60, 120, 300];
const DEFAULT_DASHBOARDS: DefaultDashKey[] = ['DA', 'DB', 'DC'];
/** Mean of the chaotic cadence below, for display. */
const CHAOTIC_MEAN_SECONDS = 105;
export const DEFAULT_COLD_START_SPREAD_MS = 90_000;
export const HERD_SPREAD_MS = 3_000;

/**
 * Builds the fleet. Devices alternate lazy/scheduled; every third device of
 * each mode is "chaotic" (irregular cadence plus a mid-run schedule switch).
 * Dashboards, floors, poll rates and ETag usage are drawn from the seed.
 */
export function buildFleet(count: number, seed: number, spreadMs: number): DeviceSpec[] {
  const rng = mulberry32(seed);
  const perMode = { lazy: 0, scheduled: 0 };
  const specs: DeviceSpec[] = [];
  for (let i = 0; i < count; i++) {
    const mode = i % 2 === 0 ? 'lazy' : 'scheduled';
    const n = perMode[mode]++;
    const chaotic = n % 3 === 1;
    const profile = PROFILES[i % PROFILES.length]!;
    // The shift by n/3 decouples the dashboard from the chaotic pattern, so
    // every dashboard gets regular and chaotic devices in both modes.
    const dashboardKey = DEFAULT_DASHBOARDS[(n + Math.floor(n / 3)) % 3]!;
    const nn = String(n + 1).padStart(2, '0');
    specs.push({
      key: `${mode === 'lazy' ? 'L' : 'S'}${nn}${chaotic ? '*' : ''}`,
      mode,
      floorSeconds: FLOORS[Math.floor(rng() * FLOORS.length)]!,
      pollSeconds: chaotic ? CHAOTIC_MEAN_SECONDS : POLLS[Math.floor(rng() * POLLS.length)]!,
      dashboardKey,
      conditional: rng() < 0.5,
      profile,
      chaotic,
      startOffsetMs: Math.floor(rng() * spreadMs),
      seed: Math.floor(rng() * 2 ** 31),
      ...(chaotic && { schedulePattern: rng() < 0.5 ? ('enter' as const) : ('leave' as const) }),
    });
  }
  return specs;
}

/**
 * Milliseconds until a device's next poll. Regular devices poll every
 * `pollSeconds` with +/-10 % jitter. Chaotic devices draw from a mixture:
 * quick repeats (1 to 3 s), mostly 5 to 90 s, sometimes 90 to 300 s and now and
 * then a long silence of 5 to 8 min.
 */
function makeDelay(spec: Pick<DeviceSpec, 'chaotic' | 'pollSeconds' | 'seed'>): () => number {
  const rng = mulberry32(spec.seed ^ 0x9e3779b9);
  if (!spec.chaotic) {
    return () => spec.pollSeconds * 1000 * (0.9 + rng() * 0.2);
  }
  return () => {
    const r = rng();
    if (r < 0.1) return 1_000 + rng() * 2_000;
    if (r < 0.6) return 5_000 * 18 ** rng();
    if (r < 0.9) return 90_000 * (300 / 90) ** rng();
    return 300_000 + rng() * 180_000;
  };
}

/**
 * The static request schedule of one device: every request time, in ms from the
 * start of the run, computed up front from the seed. It does not depend on how
 * fast the server answers, so every run with the same seed, fleet size and
 * duration asks for the same images at the same offsets.
 */
export function planRequests(
  spec: Pick<DeviceSpec, 'chaotic' | 'pollSeconds' | 'seed' | 'startOffsetMs'>,
  durationMs: number,
): number[] {
  const delay = makeDelay(spec);
  const plan: number[] = [];
  for (let t = spec.startOffsetMs; t < durationMs; t += delay()) plan.push(Math.round(t));
  return plan;
}

/** Short fingerprint of the whole fleet plan: equal hashes mean identical request schedules. */
export function planHash(
  devices: Array<
    Pick<
      DeviceSpec,
      'key' | 'mode' | 'floorSeconds' | 'conditional' | 'chaotic' | 'dashboardKey'
    > & { profile: Pick<DeviceSpec['profile'], 'id'>; plan: number[]; schedulePattern?: string }
  >,
): string {
  const h = createHash('sha256');
  for (const d of devices) {
    h.update(
      JSON.stringify([
        d.key,
        d.mode,
        d.floorSeconds,
        d.conditional,
        d.chaotic,
        d.dashboardKey,
        d.schedulePattern ?? null,
        d.profile.id,
        d.plan,
      ]),
    );
  }
  return h.digest('hex').slice(0, 12);
}
