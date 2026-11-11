import { sleep } from './api.js';
import { validateImage } from './imageCheck.js';
import type { DeviceRuntime, Profile, RequestKind, RequestRecord } from './types.js';

const PROBE_EVERY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 40_000;

/**
 * Virtual e-paper devices. Each one follows a static request plan (offsets from
 * the start of the run, fixed by the seed), like a display waking from deep
 * sleep on a timer. A device never has two requests in flight: if an answer is
 * late, its next request starts as soon as the previous one ends, and the record
 * keeps the planned time so lateness is visible. Every response is recorded with
 * its latency and `X-Render-Source` header, and the first 200 of each distinct
 * ETag is validated against the device profile.
 */
export class Simulator {
  readonly records: RequestRecord[] = [];
  private stopped = false;
  private startedAt = 0;
  private readonly paused = new Set<string>();
  private readonly etags = new Map<string, string>();
  private readonly validated = new Set<string>();
  private readonly loops: Promise<void>[] = [];

  constructor(
    private readonly imageBase: string,
    private readonly devices: DeviceRuntime[],
  ) {}

  start(startedAt: number): void {
    this.startedAt = startedAt;
    for (const dev of this.devices) this.loops.push(this.pollLoop(dev));
    this.loops.push(this.probeLoop());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all(this.loops);
  }

  /**
   * Fires `n` simultaneous requests for one device and waits for all of them.
   * The device's own poller is paused meanwhile so the burst is isolated.
   */
  async burst(dev: DeviceRuntime, n: number): Promise<{ start: number; end: number }> {
    this.paused.add(dev.key);
    const start = Date.now();
    await Promise.all(
      Array.from({ length: n }, () =>
        this.request(dev.key, dev.token, 'burst', undefined, undefined, dev.profile),
      ),
    );
    const end = Date.now();
    this.paused.delete(dev.key);
    return { start, end };
  }

  private async pollLoop(dev: DeviceRuntime): Promise<void> {
    for (const offset of dev.plan) {
      const planned = this.startedAt + offset;
      await this.sleepUntil(planned);
      if (this.stopped) return;
      if (this.paused.has(dev.key)) continue;
      const etag = dev.conditional ? this.etags.get(dev.key) : undefined;
      const rec = await this.request(
        dev.key,
        dev.token,
        'poll',
        undefined,
        etag,
        dev.profile,
        planned,
      );
      if (rec.status === 200 && rec.etag) this.etags.set(dev.key, rec.etag);
    }
  }

  /** Periodic negative checks: unknown token -> 401, out-of-range page -> 404. */
  private async probeLoop(): Promise<void> {
    const first = this.devices[0];
    for (let k = 1; !this.stopped; k++) {
      await this.sleepUntil(this.startedAt + k * PROBE_EVERY_MS);
      if (this.stopped) break;
      await this.request('probe', 'invalid-token-soak-probe', 'probe-bad-token', undefined);
      if (first) await this.request(first.key, first.token, 'probe-bad-page', 99);
    }
  }

  private async request(
    deviceKey: string,
    token: string,
    kind: RequestKind,
    page: number | undefined,
    etag?: string,
    profile?: Profile,
    plannedT?: number,
  ): Promise<RequestRecord> {
    const t = Date.now();
    const url =
      `${this.imageBase}/image?device_token=${encodeURIComponent(token)}` +
      (page !== undefined ? `&page=${page}` : '');
    let rec: RequestRecord;
    try {
      const res = await fetch(url, {
        headers: etag ? { 'If-None-Match': etag } : {},
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = Buffer.from(await res.arrayBuffer());
      rec = {
        deviceKey,
        kind,
        t,
        ...(plannedT !== undefined && { plannedT }),
        latencyMs: Date.now() - t,
        status: res.status,
        source: res.headers.get('x-render-source'),
        bytes: body.length,
        etag: res.headers.get('etag'),
      };
      const tag = rec.etag;
      if (res.status === 200 && profile && tag && !this.validated.has(`${deviceKey}|${tag}`)) {
        this.validated.add(`${deviceKey}|${tag}`);
        rec.image = await validateImage(body, profile);
      }
    } catch (err) {
      rec = {
        deviceKey,
        kind,
        t,
        ...(plannedT !== undefined && { plannedT }),
        latencyMs: Date.now() - t,
        status: 0,
        source: null,
        bytes: 0,
        etag: null,
        error: String(err).slice(0, 200),
      };
    }
    this.records.push(rec);
    return rec;
  }

  private async sleepUntil(t: number): Promise<void> {
    while (!this.stopped && Date.now() < t) {
      await sleep(Math.min(250, Math.max(1, t - Date.now())));
    }
  }
}
