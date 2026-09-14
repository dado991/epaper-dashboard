/**
 * Periodic prune job for trace events (Req 8.2, 8.3, 8.4).
 *
 * Registers a node-cron task (default hourly) that reads the current
 * `eventRetentionHours` fresh from the single-row `settings` table on every
 * run, computes a cutoff of `now - hours` and deletes every event older than
 * it via `pruneEvents`. Reading retention fresh each tick means a settings
 * change takes effect without a restart.
 *
 * `runOnce()` is awaitable so tests can drive a single prune deterministically.
 * All work is wrapped in try/catch: a failed run is logged and swallowed so one
 * bad run never crashes the schedule or the process (mirrors the
 * `DashboardScheduler` tick isolation).
 */

import { createTask, type ScheduledTask } from 'node-cron';
import type { Logger } from 'pino';

import type { DbClient } from '../../db/client.js';
import { DEFAULT_RETENTION_HOURS } from './retention.js';
import { pruneEvents } from './service.js';

/** Milliseconds in one hour. */
const MS_PER_HOUR = 3_600_000;

/** Default cron expression: at minute 0 of every hour. */
const DEFAULT_CRON_EXPRESSION = '0 * * * *';

export interface EventPruneJobOptions {
  db: DbClient;
  /** Cron expression for the periodic prune. Defaults to hourly `'0 * * * *'`. */
  cronExpression?: string;
  logger?: Logger;
}

/**
 * A node-cron-scheduled job that periodically prunes trace events older than
 * the currently configured retention window.
 */
export class EventPruneJob {
  private readonly db: DbClient;
  private readonly cronExpression: string;
  private readonly logger?: Logger;

  private task: ScheduledTask | null = null;

  constructor(options: EventPruneJobOptions) {
    this.db = options.db;
    this.cronExpression = options.cronExpression ?? DEFAULT_CRON_EXPRESSION;
    this.logger = options.logger;
  }

  /** Registers the node-cron task. No-op if already started. */
  start(): void {
    if (this.task) return;
    // `createTask` (rather than `schedule`) does not start immediately; we
    // start it explicitly so `start()`/`stop()` own the lifecycle.
    this.task = createTask(this.cronExpression, () => {
      void this.runOnce();
    });
    void this.task.start();
  }

  /** Stops and disposes the node-cron task. No-op if not started. */
  stop(): void {
    if (!this.task) return;
    void this.task.destroy();
    this.task = null;
  }

  /** True if the prune task is currently registered. */
  get isRunning(): boolean {
    return this.task !== null;
  }

  /**
   * Runs one prune: reads `eventRetentionHours` fresh from settings, computes
   * `cutoff = now - hours` and deletes every event older than it. Returns the
   * number of events deleted. On any error it logs and returns 0 so a bad run
   * never crashes the schedule.
   */
  async runOnce(): Promise<number> {
    try {
      const hours = await this.readRetentionHours();
      const cutoff = new Date(Date.now() - hours * MS_PER_HOUR).toISOString();
      return await pruneEvents(this.db, cutoff);
    } catch (err) {
      this.logger?.error(`Event prune job run failed: ${err}`);
      return 0;
    }
  }

  /**
   * Reads the current retention window in hours from the single-row settings
   * table, falling back to the default when there is no settings row or value.
   */
  private async readRetentionHours(): Promise<number> {
    const row = await this.db.query.settings.findFirst({
      columns: { eventRetentionHours: true },
    });
    return row?.eventRetentionHours ?? DEFAULT_RETENTION_HOURS;
  }
}
