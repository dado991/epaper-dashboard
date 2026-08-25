/**
 * Unit tests for the backend RenderQueue dispatcher.
 *
 * Validates:
 * - FIFO processing order
 * - Job coalescing: duplicate dashboardId jobs are merged
 * - Both coalesced callers receive the same result
 * - Jobs for different dashboardIds are not coalesced
 * - Errors propagate to all coalesced callers
 *
 * Requirements: 5.2, 5.3, 5.4
 */

import { describe, expect, it } from 'vitest';
import { RenderQueue, type RenderFetcher } from './renderQueue.js';

describe('RenderQueue', () => {
  it('processes jobs in FIFO order', async () => {
    const executionOrder: number[] = [];

    const fetcher: RenderFetcher = async (url) => {
      const id = Number.parseInt(url.split('/').pop()!, 10);
      executionOrder.push(id);
      await new Promise((r) => setTimeout(r, 10));
      return Buffer.from(`img-${id}`);
    };

    const queue = new RenderQueue({ fetcher });

    const p1 = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });
    const p2 = queue.enqueue({ dashboardId: 2, url: 'http://x/2', width: 800, height: 480 });
    const p3 = queue.enqueue({ dashboardId: 3, url: 'http://x/3', width: 800, height: 480 });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(executionOrder).toEqual([1, 2, 3]);
    expect(r1.dashboardId).toBe(1);
    expect(r2.dashboardId).toBe(2);
    expect(r3.dashboardId).toBe(3);
    expect(r1.screenshot.toString()).toBe('img-1');
    expect(r2.screenshot.toString()).toBe('img-2');
    expect(r3.screenshot.toString()).toBe('img-3');
  });

  it('coalesces duplicate queued jobs for the same dashboardId', async () => {
    let fetchCount = 0;

    const fetcher: RenderFetcher = async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 20));
      return Buffer.from('result');
    };

    const queue = new RenderQueue({ fetcher });

    // Enqueue a job that will block (takes 20ms)
    const pBlocking = queue.enqueue({
      dashboardId: 99,
      url: 'http://x/99',
      width: 800,
      height: 480,
    });

    // Enqueue two jobs for the same dashboard — they should coalesce
    const pA = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });
    const pB = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });

    const [, resultA, resultB] = await Promise.all([pBlocking, pA, pB]);

    // Only 2 fetcher calls: one for dashboardId 99, one for dashboardId 1
    expect(fetchCount).toBe(2);

    // Both coalesced callers receive the same result
    expect(resultA.dashboardId).toBe(1);
    expect(resultB.dashboardId).toBe(1);
    expect(resultA.screenshot).toEqual(resultB.screenshot);
  });

  it('does not coalesce jobs for different dashboardIds', async () => {
    let fetchCount = 0;

    const fetcher: RenderFetcher = async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 10));
      return Buffer.from('result');
    };

    const queue = new RenderQueue({ fetcher });

    const p1 = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });
    const p2 = queue.enqueue({ dashboardId: 2, url: 'http://x/2', width: 800, height: 480 });

    await Promise.all([p1, p2]);

    expect(fetchCount).toBe(2);
  });

  it('does not coalesce a job that is currently being processed', async () => {
    let fetchCount = 0;

    const fetcher: RenderFetcher = async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 30));
      return Buffer.from(`result-${fetchCount}`);
    };

    const queue = new RenderQueue({ fetcher });

    // First job for dashboardId 1 starts immediately
    const p1 = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });

    // Give it a tick to start processing
    await new Promise((r) => setTimeout(r, 5));

    // Now enqueue another job for the same dashboardId
    // This one should NOT coalesce because the first is already in-progress
    const p2 = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });

    const [r1, r2] = await Promise.all([p1, p2]);

    // Both should have been fetched separately since first was already in-progress
    expect(fetchCount).toBe(2);
    expect(r1.screenshot.toString()).toBe('result-1');
    expect(r2.screenshot.toString()).toBe('result-2');
  });

  it('propagates errors to all coalesced callers', async () => {
    const fetcher: RenderFetcher = async (url) => {
      await new Promise((r) => setTimeout(r, 10));
      const id = Number.parseInt(url.split('/').pop()!, 10);
      if (id === 1) throw new Error('render failed');
      return Buffer.from('ok');
    };

    const queue = new RenderQueue({ fetcher });

    // Block with another job first so coalescing can happen
    const pBlock = queue.enqueue({
      dashboardId: 99,
      url: 'http://x/99',
      width: 800,
      height: 480,
    });

    // Two coalesced jobs for dashboardId 1 which will fail
    const pA = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });
    const pB = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });

    // Attach catch handlers immediately to avoid unhandled rejection warnings
    const catchA = pA.catch((e: Error) => e);
    const catchB = pB.catch((e: Error) => e);

    await pBlock; // This should succeed

    const errA = await catchA;
    const errB = await catchB;

    expect(errA).toBeInstanceOf(Error);
    expect((errA as Error).message).toBe('render failed');
    expect(errB).toBeInstanceOf(Error);
    expect((errB as Error).message).toBe('render failed');
  });

  it('reports correct queue length', async () => {
    const fetcher: RenderFetcher = async () => {
      await new Promise((r) => setTimeout(r, 30));
      return Buffer.from('ok');
    };

    const queue = new RenderQueue({ fetcher });

    expect(queue.length).toBe(0);

    const p1 = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });
    const p2 = queue.enqueue({ dashboardId: 2, url: 'http://x/2', width: 800, height: 480 });
    const p3 = queue.enqueue({ dashboardId: 3, url: 'http://x/3', width: 800, height: 480 });

    // Queue starts processing immediately, so length reflects total items
    expect(queue.length).toBeGreaterThanOrEqual(2);

    await Promise.all([p1, p2, p3]);
    expect(queue.length).toBe(0);
  });

  it('reports processing state correctly', async () => {
    const fetcher: RenderFetcher = async () => {
      await new Promise((r) => setTimeout(r, 30));
      return Buffer.from('ok');
    };

    const queue = new RenderQueue({ fetcher });

    expect(queue.isProcessing).toBe(false);

    const p = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });

    // Give it a tick to start
    await new Promise((r) => setTimeout(r, 5));
    expect(queue.isProcessing).toBe(true);

    await p;
    expect(queue.isProcessing).toBe(false);
  });

  it('continues processing after a failed job', async () => {
    let callCount = 0;

    const fetcher: RenderFetcher = async (url) => {
      callCount++;
      await new Promise((r) => setTimeout(r, 10));
      const id = Number.parseInt(url.split('/').pop()!, 10);
      if (id === 1) throw new Error('fail');
      return Buffer.from('ok');
    };

    const queue = new RenderQueue({ fetcher });

    const p1 = queue.enqueue({ dashboardId: 1, url: 'http://x/1', width: 800, height: 480 });
    const p2 = queue.enqueue({ dashboardId: 2, url: 'http://x/2', width: 800, height: 480 });

    // Attach catch to p1 immediately to avoid unhandled rejection
    const errP1 = p1.catch((e: Error) => e);

    const r2 = await p2;
    const err1 = await errP1;

    expect(err1).toBeInstanceOf(Error);
    expect((err1 as Error).message).toBe('fail');
    expect(r2.dashboardId).toBe(2);
    expect(callCount).toBe(2);
  });
});
