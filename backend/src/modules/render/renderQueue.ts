/**
 * Backend render-job dispatcher (Requirements 5.2, 5.3, 5.4).
 *
 * An in-process FIFO queue that serializes calls to the render container's
 * POST /render endpoint. Coalesces duplicate queued jobs for the same
 * dashboardId — if dashboardId X is already queued (but not yet started),
 * a second enqueue for X will not add another job; instead it shares the
 * same promise resolution.
 *
 * The render container URL is configured via env RENDER_SERVICE_URL
 * (default: http://render:3000).
 *
 * The internal render-target URL pattern:
 *   http://backend:<INTERNAL_PORT>/internal/render/:dashboardId
 */

export interface RenderJobInput {
  dashboardId: number;
  url: string;
  width: number;
  height: number;
}

export interface RenderJobResult {
  dashboardId: number;
  screenshot: Buffer;
}

interface QueueEntry {
  input: RenderJobInput;
  /** All promises waiting on this job's completion. */
  resolvers: Array<{
    resolve: (result: RenderJobResult) => void;
    reject: (error: Error) => void;
  }>;
}

export type RenderFetcher = (
  url: string,
  width: number,
  height: number,
) => Promise<Buffer>;

export interface RenderQueueOptions {
  /**
   * The function that actually calls the render container's POST /render.
   * Injected for testability.
   */
  fetcher: RenderFetcher;
}

/**
 * Creates the default HTTP fetcher that calls the render container.
 * Uses native `fetch` (Node 18+).
 */
export function createHttpFetcher(renderServiceUrl: string): RenderFetcher {
  return async (url: string, width: number, height: number): Promise<Buffer> => {
    const response = await fetch(`${renderServiceUrl}/render`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, width, height }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(
        `Render service returned ${response.status}: ${text.slice(0, 200)}`,
      );
    }

    const arrayBuf = await response.arrayBuffer();
    return Buffer.from(arrayBuf);
  };
}

export class RenderQueue {
  private queue: QueueEntry[] = [];
  private processing = false;
  private readonly fetcher: RenderFetcher;

  constructor(options: RenderQueueOptions) {
    this.fetcher = options.fetcher;
  }

  /**
   * Enqueues a render job for the given dashboard. If a job for the same
   * dashboardId is already queued (not yet started), the request is coalesced
   * — both callers receive the same result.
   */
  enqueue(input: RenderJobInput): Promise<RenderJobResult> {
    // Check for an existing queued (not-in-progress) job for this dashboardId.
    // The first entry in the queue may be in-progress, so skip it when checking.
    const existingIndex = this.queue.findIndex(
      (entry, idx) => idx > 0 && entry.input.dashboardId === input.dashboardId,
    );

    // Also check index 0 if the queue is not currently processing
    const coalesceable =
      existingIndex >= 0
        ? this.queue[existingIndex]!
        : !this.processing && this.queue.length > 0 && this.queue[0]!.input.dashboardId === input.dashboardId
          ? this.queue[0]!
          : null;

    if (coalesceable) {
      return new Promise<RenderJobResult>((resolve, reject) => {
        coalesceable.resolvers.push({ resolve, reject });
      });
    }

    return new Promise<RenderJobResult>((resolve, reject) => {
      this.queue.push({
        input,
        resolvers: [{ resolve, reject }],
      });
      this.processQueue();
    });
  }

  /**
   * Returns the number of jobs currently queued (including the one in-progress).
   */
  get length(): number {
    return this.queue.length;
  }

  /**
   * Returns true if a job is currently being processed.
   */
  get isProcessing(): boolean {
    return this.processing;
  }

  /**
   * Returns the set of dashboardIds currently queued (for inspection/testing).
   */
  get queuedDashboardIds(): number[] {
    return this.queue.map((e) => e.input.dashboardId);
  }

  private processQueue(): void {
    if (this.processing) return;
    if (this.queue.length === 0) return;

    this.processing = true;
    this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    while (this.queue.length > 0) {
      const entry = this.queue[0]!;

      try {
        const screenshot = await this.fetcher(
          entry.input.url,
          entry.input.width,
          entry.input.height,
        );
        const result: RenderJobResult = {
          dashboardId: entry.input.dashboardId,
          screenshot,
        };
        for (const { resolve } of entry.resolvers) {
          resolve(result);
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        for (const { reject } of entry.resolvers) {
          reject(error);
        }
      }

      // Remove the completed entry
      this.queue.shift();
    }

    this.processing = false;
  }
}
