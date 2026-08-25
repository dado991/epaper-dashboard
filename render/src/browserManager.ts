/**
 * Browser Manager — manages a lazy-launched Puppeteer Browser singleton,
 * a single-concurrency FIFO render queue, and an idle-timeout shutdown.
 *
 * Design invariants (Requirements 5.2, 5.3, 5.4):
 * - At most one Page is open at any time (concurrency 1 FIFO queue).
 * - The browser is launched lazily on the first render request.
 * - After the queue drains, an idle timer starts. If no new job arrives
 *   before it fires, the browser is closed. The next request re-launches.
 */

import puppeteer, { type Browser } from 'puppeteer';

export interface RenderJob {
  url: string;
  width: number;
  height: number;
}

export interface RenderResult {
  screenshot: Buffer;
}

interface QueuedJob {
  job: RenderJob;
  resolve: (result: RenderResult) => void;
  reject: (error: Error) => void;
}

export interface BrowserManagerOptions {
  /** Idle timeout in milliseconds after queue drains. Default: 600000 (10 min). */
  idleTimeoutMs?: number;
}

export class BrowserManager {
  private browser: Browser | null = null;
  private queue: QueuedJob[] = [];
  private processing = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleTimeoutMs: number;
  private closed = false;

  constructor(options: BrowserManagerOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? 10 * 60 * 1000;
  }

  /**
   * Enqueues a render job. Returns a promise that resolves with the PNG
   * screenshot buffer once the job is processed.
   */
  render(job: RenderJob): Promise<RenderResult> {
    if (this.closed) {
      return Promise.reject(new Error('BrowserManager is closed'));
    }

    return new Promise<RenderResult>((resolve, reject) => {
      this.queue.push({ job, resolve, reject });
      this.processQueue();
    });
  }

  /**
   * Returns true if the browser process is currently alive.
   */
  isBrowserRunning(): boolean {
    return this.browser !== null;
  }

  /**
   * Returns the number of queued (not yet started) jobs.
   */
  get queueLength(): number {
    return this.queue.length;
  }

  /**
   * Returns true if a job is currently being processed.
   */
  get isProcessing(): boolean {
    return this.processing;
  }

  /**
   * Shuts down the manager: closes the browser if running, rejects any
   * pending jobs, and prevents new jobs from being enqueued.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();

    // Reject pending jobs
    for (const queued of this.queue) {
      queued.reject(new Error('BrowserManager is shutting down'));
    }
    this.queue = [];

    await this.closeBrowser();
  }

  private processQueue(): void {
    if (this.processing) return;
    if (this.queue.length === 0) return;

    this.processing = true;
    this.clearIdleTimer();

    this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      try {
        const result = await this.executeJob(item.job);
        item.resolve(result);
      } catch (err) {
        item.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }

    this.processing = false;
    this.startIdleTimer();
  }

  private async executeJob(job: RenderJob): Promise<RenderResult> {
    const browser = await this.ensureBrowser();
    const page = await browser.newPage();

    try {
      await page.setViewport({
        width: job.width,
        height: job.height,
        deviceScaleFactor: 1,
      });

      await page.goto(job.url, { waitUntil: 'networkidle0', timeout: 30_000 });

      const screenshot = await page.screenshot({
        type: 'png',
        fullPage: true,
      });

      return { screenshot: Buffer.from(screenshot) };
    } finally {
      await page.close();
    }
  }

  private async ensureBrowser(): Promise<Browser> {
    if (!this.browser) {
      this.browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
      });
    }
    return this.browser;
  }

  private startIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.closeBrowser();
    }, this.idleTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async closeBrowser(): Promise<void> {
    if (this.browser) {
      try {
        await this.browser.close();
      } catch {
        // Browser may already be dead
      }
      this.browser = null;
    }
  }
}
