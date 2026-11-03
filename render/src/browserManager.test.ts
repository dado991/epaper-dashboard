/**
 * Unit tests for the BrowserManager FIFO queue and idle-timeout lifecycle.
 * Puppeteer is mocked — no real browser is launched.
 *
 * Validates:
 * - Jobs are processed one at a time (FIFO, concurrency 1) — Requirement 5.4
 * - Idle timeout closes the browser — Requirement 5.3
 * - Next job after idle shutdown re-launches the browser — Requirement 5.3
 * - Browser is not launched until the first render request — Requirement 5.3
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock puppeteer at the module level
vi.mock('puppeteer', () => {
  const mockScreenshot = vi.fn().mockResolvedValue(Buffer.from('fake-png'));
  const mockClose = vi.fn().mockResolvedValue(undefined);
  const mockGoto = vi.fn().mockResolvedValue(undefined);
  const mockSetViewport = vi.fn().mockResolvedValue(undefined);

  const mockPage = {
    setViewport: mockSetViewport,
    goto: mockGoto,
    screenshot: mockScreenshot,
    close: mockClose,
  };

  const mockNewPage = vi.fn().mockResolvedValue(mockPage);
  const mockBrowserClose = vi.fn().mockResolvedValue(undefined);

  const mockBrowser = {
    newPage: mockNewPage,
    close: mockBrowserClose,
  };

  const mockLaunch = vi.fn().mockResolvedValue(mockBrowser);

  return {
    default: {
      launch: mockLaunch,
    },
    __mockLaunch: mockLaunch,
    __mockBrowser: mockBrowser,
    __mockPage: mockPage,
    __mockNewPage: mockNewPage,
    __mockBrowserClose: mockBrowserClose,
  };
});

import { BrowserManager } from './browserManager.js';

// Access mock internals
const puppeteerMock = await import('puppeteer');
const {
  __mockLaunch: mockLaunch,
  __mockBrowserClose: mockBrowserClose,
  __mockNewPage: mockNewPage,
  __mockPage: mockPage,
} = puppeteerMock as unknown as {
  __mockLaunch: ReturnType<typeof vi.fn>;
  __mockBrowserClose: ReturnType<typeof vi.fn>;
  __mockNewPage: ReturnType<typeof vi.fn>;
  __mockPage: {
    setViewport: ReturnType<typeof vi.fn>;
    goto: ReturnType<typeof vi.fn>;
    screenshot: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
};

describe('BrowserManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not launch browser until the first render request', () => {
    const manager = new BrowserManager({ idleTimeoutMs: 1000 });
    expect(manager.isBrowserRunning()).toBe(false);
    expect(mockLaunch).not.toHaveBeenCalled();
    // Cleanup
    manager.shutdown();
  });

  it('launches browser on first render, closes page after screenshot', async () => {
    const manager = new BrowserManager({ idleTimeoutMs: 60_000 });

    const resultPromise = manager.render({
      url: 'http://backend:8082/internal/render/1',
      width: 800,
      height: 480,
    });

    const result = await resultPromise;

    expect(mockLaunch).toHaveBeenCalledTimes(1);
    expect(mockNewPage).toHaveBeenCalledTimes(1);
    expect(mockPage.setViewport).toHaveBeenCalledWith({
      width: 800,
      height: 480,
      deviceScaleFactor: 1,
    });
    expect(mockPage.goto).toHaveBeenCalledWith('http://backend:8082/internal/render/1', {
      waitUntil: 'networkidle0',
      timeout: 30_000,
    });
    expect(mockPage.screenshot).toHaveBeenCalledWith({ type: 'png', fullPage: true });
    expect(mockPage.close).toHaveBeenCalledTimes(1);
    expect(result.screenshot).toBeInstanceOf(Buffer);

    await manager.shutdown();
  });

  it('processes jobs one at a time in FIFO order', async () => {
    vi.useRealTimers();
    const executionOrder: number[] = [];

    // Override goto to track execution order and add a small delay
    mockPage.goto.mockImplementation(async (url: string) => {
      const id = Number.parseInt(url.split('/').pop()!, 10);
      executionOrder.push(id);
      // Simulate some async work
      await new Promise((r) => setTimeout(r, 10));
    });

    const manager = new BrowserManager({ idleTimeoutMs: 60_000 });

    // Enqueue 3 jobs quickly
    const p1 = manager.render({ url: 'http://x/1', width: 800, height: 480 });
    const p2 = manager.render({ url: 'http://x/2', width: 800, height: 480 });
    const p3 = manager.render({ url: 'http://x/3', width: 800, height: 480 });

    await Promise.all([p1, p2, p3]);

    // Jobs should have been processed in order 1, 2, 3
    expect(executionOrder).toEqual([1, 2, 3]);
    // Browser should have been launched only once
    expect(mockLaunch).toHaveBeenCalledTimes(1);
    // 3 pages opened (one per job)
    expect(mockNewPage).toHaveBeenCalledTimes(3);

    await manager.shutdown();
  });

  it('closes browser after idle timeout', async () => {
    vi.useRealTimers();
    const manager = new BrowserManager({ idleTimeoutMs: 50 });

    // Do one render to launch the browser
    await manager.render({ url: 'http://x/1', width: 800, height: 480 });

    expect(manager.isBrowserRunning()).toBe(true);
    expect(mockBrowserClose).not.toHaveBeenCalled();

    // Wait for the idle timeout to fire (50ms + small buffer)
    await new Promise((r) => setTimeout(r, 100));

    expect(mockBrowserClose).toHaveBeenCalledTimes(1);
    expect(manager.isBrowserRunning()).toBe(false);

    await manager.shutdown();
  });

  it('re-launches browser after idle shutdown when a new job arrives', async () => {
    vi.useRealTimers();
    const manager = new BrowserManager({ idleTimeoutMs: 50 });

    // First render - launches browser
    await manager.render({ url: 'http://x/1', width: 800, height: 480 });
    expect(mockLaunch).toHaveBeenCalledTimes(1);

    // Wait for idle timeout
    await new Promise((r) => setTimeout(r, 100));
    expect(mockBrowserClose).toHaveBeenCalledTimes(1);
    expect(manager.isBrowserRunning()).toBe(false);

    // Second render after idle - re-launches browser
    await manager.render({ url: 'http://x/2', width: 800, height: 480 });
    expect(mockLaunch).toHaveBeenCalledTimes(2);

    await manager.shutdown();
  });

  it('resets idle timer when a new job arrives before timeout', async () => {
    vi.useRealTimers();
    const manager = new BrowserManager({ idleTimeoutMs: 100 });

    // First render
    await manager.render({ url: 'http://x/1', width: 800, height: 480 });

    // Wait 60ms (less than idle timeout)
    await new Promise((r) => setTimeout(r, 60));
    expect(mockBrowserClose).not.toHaveBeenCalled();

    // New render resets the timer
    await manager.render({ url: 'http://x/2', width: 800, height: 480 });

    // Wait another 60ms (total 120ms from start, but only 60 from last job)
    await new Promise((r) => setTimeout(r, 60));
    expect(mockBrowserClose).not.toHaveBeenCalled();

    // Wait 50 more ms to pass the 100ms idle timeout from last job
    await new Promise((r) => setTimeout(r, 50));
    expect(mockBrowserClose).toHaveBeenCalledTimes(1);

    await manager.shutdown();
  });

  it('rejects new jobs after shutdown', async () => {
    const manager = new BrowserManager({ idleTimeoutMs: 60_000 });
    await manager.shutdown();

    await expect(manager.render({ url: 'http://x/1', width: 800, height: 480 })).rejects.toThrow(
      'BrowserManager is closed',
    );
  });

  it('rejects pending jobs on shutdown', async () => {
    vi.useRealTimers();
    // Make goto block indefinitely
    let blockResolve: (() => void) | undefined = undefined;
    mockPage.goto.mockImplementation(
      () =>
        new Promise<void>((r) => {
          blockResolve = r;
        }),
    );

    const manager = new BrowserManager({ idleTimeoutMs: 60_000 });

    // First job will block in goto
    const _p1 = manager.render({ url: 'http://x/1', width: 800, height: 480 });
    // Second job should be in the queue
    const p2 = manager.render({ url: 'http://x/2', width: 800, height: 480 });

    // Give the event loop a tick to start processing
    await new Promise((r) => setTimeout(r, 10));

    // Shutdown should reject the queued job
    const shutdownPromise = manager.shutdown();

    // Unblock the first job so shutdown can proceed
    blockResolve!();
    await shutdownPromise;

    // The queued job (p2) should be rejected
    await expect(p2).rejects.toThrow('shutting down');

    // p1 may resolve or reject depending on timing — we just need p2 rejected
  });
});
