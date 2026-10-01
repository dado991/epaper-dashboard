/**
 * Process-wide quiesce flag for the Backup & Restore feature (Req 9).
 *
 * A single {@link RestoreGate} instance is created in `index.ts` and injected
 * into the components that must stand down while a restore is applying live
 * data:
 *
 * - **DashboardScheduler** — `tick()` early-returns `0` while the gate is active
 *   so no scheduled render runs during a restore (Req 9.1).
 * - **Image-serving renderer path** — serves the last cached image or 503s
 *   rather than triggering a fresh render while active (Req 9.3).
 * - **Admin write routes** — mutating methods are rejected with 503 while active
 *   (Req 9.2).
 * - **Backup routes** — `GET /api/backup` and a second `POST /api/restore` are
 *   rejected with 503 while active (Req 15).
 *
 * The gate is deliberately tiny: a single boolean toggled by the restore
 * orchestrator (`begin()`/`end()`), read via {@link RestoreGate.isActive}. Its
 * structural shape satisfies the `RestoreGateLike` interface in
 * `routes.ts` (`{ readonly isActive: boolean }`).
 */
export class RestoreGate {
  private active = false;

  /** Activate the gate — a restore is now applying live data (Req 9.4). */
  begin(): void {
    this.active = true;
  }

  /**
   * Deactivate the gate — the restore has finished. Always called in the
   * orchestrator's `finally` so a failed restore never freezes the
   * installation (Req 9.5, 12.1).
   */
  end(): void {
    this.active = false;
  }

  /** True while a restore is in progress and dependents must stand down. */
  get isActive(): boolean {
    return this.active;
  }
}
