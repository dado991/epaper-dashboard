import { sleep } from './api.js';
import type { DeviceRuntime, RequestKind, RequestRecord } from './types.js';

const PROBE_EVERY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 40_000;

/**
 * Virtual e-paper devices. Each one polls `GET /image` on its own cadence
 * (with +/-10 % jitter), like a real display waking from deep sleep. Every
 * response is recorded with its latency and `X-Render-Source` header.
 */
export class Simulator {
  readonly records: RequestRecord[] = [];
  private stopped = false;
  private readonly paused = new Set<string>();
  private readonly etags = new Map<string, string>();
  private readonly loops: Promise<void>[] = [];

  constructor(
    private readonly imageBase: string,
    private readonly devices: DeviceRuntime[],
  ) {}

  start(): void {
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
      Array.from({ length: n }, () => this.request(dev.key, dev.token, 'burst', undefined)),
    );
    const end = Date.now();
    this.paused.delete(dev.key);
    return { start, end };
  }

  private async pollLoop(dev: DeviceRuntime): Promise<void> {
    // Small stagger so the six devices do not all hit the cold cache in the
    // same millisecond, but still start together (cold-start behaviour).
    await this.sleepUnlessStopped(Math.random() * 3_000);
    while (!this.stopped) {
      if (!this.paused.has(dev.key)) {
        const etag = dev.conditional ? this.etags.get(dev.key) : undefined;
        const rec = await this.request(dev.key, dev.token, 'poll', undefined, etag);
        if (rec.status === 200 && rec.etag) this.etags.set(dev.key, rec.etag);
      }
      await this.sleepUnlessStopped(dev.pollSeconds * 1000 * (0.9 + Math.random() * 0.2));
    }
  }

  /** Periodic negative checks: unknown token -> 401, out-of-range page -> 404. */
  private async probeLoop(): Promise<void> {
    const first = this.devices[0];
    while (!this.stopped) {
      await this.sleepUnlessStopped(PROBE_EVERY_MS);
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
        latencyMs: Date.now() - t,
        status: res.status,
        source: res.headers.get('x-render-source'),
        bytes: body.length,
        etag: res.headers.get('etag'),
      };
    } catch (err) {
      rec = {
        deviceKey,
        kind,
        t,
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

  private async sleepUnlessStopped(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!this.stopped && Date.now() < end) {
      await sleep(Math.min(250, end - Date.now()));
    }
  }
}
