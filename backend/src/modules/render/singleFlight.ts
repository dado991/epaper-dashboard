/**
 * Single-flight with rerun-if-outdated.
 *
 * Concurrent callers for the same key normally share one running piece of work.
 * Joining is only correct if that work started from the same inputs the caller
 * would use now. Each running entry therefore records the revision it started
 * with; a caller whose current revision differs joins one per-key `next` run
 * instead, which starts when the running one settles and reads the revision
 * again at its own start. All outdated callers share that single `next`, so a
 * key has at most one running and one pending run. A failing `next` does not
 * schedule another run; the caller (or the scheduler) retries.
 *
 * Revisions are read synchronously by the caller, so no other task can run
 * between the read and the join/start decision.
 */
export class RerunSingleFlight<R, Rev> {
  private readonly entries = new Map<string, Entry<R, Rev>>();

  constructor(private readonly same: (a: Rev, b: Rev) => boolean) {}

  /**
   * @param readRev synchronous read of the current revision; called now, and
   *   again when a pending `next` run starts.
   * @param work the work to run for a revision (called with the revision read
   *   at its own start).
   */
  run(key: string, readRev: () => Rev, work: (rev: Rev) => Promise<R>): Promise<R> {
    const rev = readRev();
    const entry = this.entries.get(key);
    if (!entry) {
      return this.start(key, rev, work).promise;
    }
    if (this.same(entry.rev, rev)) {
      return entry.promise;
    }
    if (!entry.next) {
      let resolve!: (value: R | PromiseLike<R>) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<R>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      entry.next = { promise, resolve, reject, readRev, work };
    }
    return entry.next.promise;
  }

  /** Forgets all entries (tests only). */
  clear(): void {
    this.entries.clear();
  }

  /** True if work for this key is running (or pending). */
  isInFlight(key: string): boolean {
    return this.entries.has(key);
  }

  private start(key: string, rev: Rev, work: (rev: Rev) => Promise<R>): Entry<R, Rev> {
    const entry: Entry<R, Rev> = { rev, promise: undefined as unknown as Promise<R>, next: null };
    // Register before running so re-entrant calls for the key see the entry.
    this.entries.set(key, entry);
    try {
      entry.promise = work(rev);
    } catch (err) {
      entry.promise = Promise.reject(err);
    }
    const onSettled = (): void => {
      const next = entry.next;
      if (!next) {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        return;
      }
      // Promote the pending run: it reads the revision now, at its own start.
      this.entries.delete(key);
      let started: Entry<R, Rev>;
      try {
        started = this.start(key, next.readRev(), next.work);
      } catch (err) {
        next.reject(err);
        return;
      }
      started.promise.then(next.resolve, next.reject);
    };
    entry.promise.then(onSettled, onSettled);
    return entry;
  }
}

interface Entry<R, Rev> {
  rev: Rev;
  promise: Promise<R>;
  next: Pending<R, Rev> | null;
}

interface Pending<R, Rev> {
  promise: Promise<R>;
  resolve: (value: R | PromiseLike<R>) => void;
  reject: (reason: unknown) => void;
  readRev: () => Rev;
  work: (rev: Rev) => Promise<R>;
}
