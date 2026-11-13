import { describe, expect, it } from 'vitest';
import { RerunSingleFlight } from './singleFlight.js';

/** A controllable unit of work: resolves/rejects when the test says so. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('RerunSingleFlight', () => {
  function setup() {
    let rev = 0;
    const flight = new RerunSingleFlight<string, number>((a, b) => a === b);
    const started: Array<{ rev: number; d: ReturnType<typeof deferred<string>> }> = [];
    const work = (r: number) => {
      const d = deferred<string>();
      started.push({ rev: r, d });
      return d.promise;
    };
    const run = (key = 'k') => flight.run(key, () => rev, work);
    return {
      flight,
      started,
      run,
      setRev: (r: number) => {
        rev = r;
      },
    };
  }

  it('joins the running work when the revision is unchanged', async () => {
    const t = setup();
    const a = t.run();
    const b = t.run();
    expect(t.started).toHaveLength(1);
    t.started[0]!.d.resolve('x');
    expect(await a).toBe('x');
    expect(await b).toBe('x');
    expect(t.flight.isInFlight('k')).toBe(false);
  });

  it('an outdated caller waits for a follow-up run that starts after the first settles', async () => {
    const t = setup();
    const first = t.run();
    t.setRev(1);
    const outdated = t.run();
    expect(t.started).toHaveLength(1);
    t.started[0]!.d.resolve('old');
    expect(await first).toBe('old');
    await Promise.resolve();
    await Promise.resolve();
    expect(t.started).toHaveLength(2);
    expect(t.started[1]!.rev).toBe(1);
    t.started[1]!.d.resolve('new');
    expect(await outdated).toBe('new');
    expect(t.flight.isInFlight('k')).toBe(false);
  });

  it('several outdated callers share one follow-up: two runs in total', async () => {
    const t = setup();
    const first = t.run();
    t.setRev(1);
    const o1 = t.run();
    const o2 = t.run();
    const o3 = t.run();
    t.started[0]!.d.resolve('old');
    await first;
    await new Promise((r) => setTimeout(r, 0));
    expect(t.started).toHaveLength(2);
    t.started[1]!.d.resolve('new');
    expect(await Promise.all([o1, o2, o3])).toEqual(['new', 'new', 'new']);
    expect(t.started).toHaveLength(2);
  });

  it('the follow-up reads the revision at its own start', async () => {
    const t = setup();
    const first = t.run();
    t.setRev(1);
    const outdated = t.run();
    t.setRev(2); // another edit while the follow-up is still pending
    t.started[0]!.d.resolve('old');
    await first;
    await new Promise((r) => setTimeout(r, 0));
    expect(t.started[1]!.rev).toBe(2);
    t.started[1]!.d.resolve('new');
    await outdated;
  });

  it('a caller matching the promoted follow-up joins it instead of queueing another', async () => {
    const t = setup();
    const first = t.run();
    t.setRev(1);
    const outdated = t.run();
    t.started[0]!.d.resolve('old');
    await first;
    await new Promise((r) => setTimeout(r, 0));
    const joiner = t.run(); // revision still 1 = the follow-up's revision
    expect(t.started).toHaveLength(2);
    t.started[1]!.d.resolve('new');
    expect(await joiner).toBe('new');
    await outdated;
  });

  it('an edit while the follow-up runs queues one more run', async () => {
    const t = setup();
    const first = t.run();
    t.setRev(1);
    const o1 = t.run();
    t.started[0]!.d.resolve('a');
    await first;
    await new Promise((r) => setTimeout(r, 0));
    t.setRev(2);
    const o2 = t.run();
    t.started[1]!.d.resolve('b');
    expect(await o1).toBe('b');
    await new Promise((r) => setTimeout(r, 0));
    expect(t.started).toHaveLength(3);
    t.started[2]!.d.resolve('c');
    expect(await o2).toBe('c');
  });

  it('runs the follow-up even when the running work fails; the first callers see the failure', async () => {
    const t = setup();
    const first = t.run();
    const firstSettled = first.then(
      () => 'ok',
      (e: Error) => e.message,
    );
    t.setRev(1);
    const outdated = t.run();
    t.started[0]!.d.reject(new Error('boom'));
    expect(await firstSettled).toBe('boom');
    await new Promise((r) => setTimeout(r, 0));
    expect(t.started).toHaveLength(2);
    t.started[1]!.d.resolve('new');
    expect(await outdated).toBe('new');
  });

  it('a failing follow-up does not schedule another run', async () => {
    const t = setup();
    const first = t.run();
    t.setRev(1);
    const outdated = t.run();
    const outdatedSettled = outdated.then(
      () => 'ok',
      (e: Error) => e.message,
    );
    t.started[0]!.d.resolve('old');
    await first;
    await new Promise((r) => setTimeout(r, 0));
    t.started[1]!.d.reject(new Error('again'));
    expect(await outdatedSettled).toBe('again');
    await new Promise((r) => setTimeout(r, 0));
    expect(t.started).toHaveLength(2);
    expect(t.flight.isInFlight('k')).toBe(false);
  });

  it('keys are independent', async () => {
    const t = setup();
    const a = t.run('a');
    const b = t.run('b');
    expect(t.started).toHaveLength(2);
    t.started[0]!.d.resolve('a');
    t.started[1]!.d.resolve('b');
    expect([await a, await b]).toEqual(['a', 'b']);
  });

  it('a synchronous throw in the work becomes a rejection and frees the key', async () => {
    const flight = new RerunSingleFlight<string, number>((a, b) => a === b);
    const p = flight.run(
      'k',
      () => 0,
      () => {
        throw new Error('sync');
      },
    );
    await expect(p).rejects.toThrow('sync');
    await new Promise((r) => setTimeout(r, 0));
    expect(flight.isInFlight('k')).toBe(false);
  });
});
