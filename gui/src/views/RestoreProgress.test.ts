import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import RestoreProgress from './RestoreProgress.vue';
import { getRestoreStatus, type RestoreJobRecord } from '../api';

/**
 * RestoreProgress tests (Task 9.3).
 *
 * The view polls `getRestoreStatus` every 1000ms, renders the ordered step log,
 * stops polling once the job reaches a terminal state, and — on a `completed`
 * record — redirects to `/login` after a 4000ms grace delay so the user can read
 * the "credentials are never stored in a backup" message. The redirect target
 * is the post-restore credentials-only page (`/setup/credentials`).
 *
 * `../api` (getRestoreStatus) is mocked to return controlled records, and
 * vue-router's `useRoute`/`useRouter` are mocked to supply `params.jobId` and a
 * spyable `replace`. Fake timers drive both the poll interval and the redirect
 * timer, with `flushPromises()` resolving the async poll between advances.
 *
 * Validates: Requirements 13.4, 11.4.
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    getRestoreStatus: vi.fn(),
  };
});

const replaceMock = vi.fn();
vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { jobId: 'job-123' } }),
  useRouter: () => ({ replace: replaceMock }),
}));

const getRestoreStatusMock = vi.mocked(getRestoreStatus);

const POLL_INTERVAL_MS = 1000;
const COMPLETE_REDIRECT_MS = 4000;

type Step = RestoreJobRecord['steps'][number];

function step(phase: Step['phase'], message: string): Step {
  return { at: '2024-01-01T00:00:00.000Z', phase, message };
}

function makeRecord(overrides: Partial<RestoreJobRecord> = {}): RestoreJobRecord {
  return {
    id: 'job-123',
    phase: 'validate',
    status: 'running',
    steps: [],
    liveDataChanged: false,
    ...overrides,
  };
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

function find(wrapper: VueWrapper, testId: string) {
  return wrapper.find(`[data-testid="${testId}"]`);
}

/** Advance one poll interval and let the async poll + render settle. */
async function tickPoll(): Promise<void> {
  await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
  await flushPromises();
}

describe('RestoreProgress (Task 9.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('updates the step log across polls (Req 13.4)', async () => {
    getRestoreStatusMock
      .mockResolvedValueOnce(
        makeRecord({
          phase: 'validate',
          steps: [step('validate', 'Validating archive')],
        }),
      )
      .mockResolvedValue(
        makeRecord({
          phase: 'apply',
          steps: [
            step('validate', 'Validating archive'),
            step('transform', 'Transforming records'),
            step('apply', 'Applying restore'),
          ],
        }),
      );

    const wrapper = mount(RestoreProgress);
    // Resolve the onMounted poll.
    await flushPromises();

    let log = get(wrapper, 'restore-log').text();
    expect(log).toContain('Validating archive');
    expect(log).not.toContain('Applying restore');

    // Next poll brings the fuller step list.
    await tickPoll();

    log = get(wrapper, 'restore-log').text();
    expect(log).toContain('Validating archive');
    expect(log).toContain('Transforming records');
    expect(log).toContain('Applying restore');
    expect(getRestoreStatusMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('stops polling once the job reaches a terminal state (Req 13.4)', async () => {
    getRestoreStatusMock.mockResolvedValue(
      makeRecord({
        phase: 'finalize',
        status: 'completed',
        steps: [step('finalize', 'Restore complete')],
        liveDataChanged: true,
      }),
    );

    mount(RestoreProgress);
    await flushPromises();

    const callsAfterTerminal = getRestoreStatusMock.mock.calls.length;
    expect(callsAfterTerminal).toBe(1);

    // Advancing well past several poll intervals must not trigger more polls.
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5);
    await flushPromises();

    expect(getRestoreStatusMock.mock.calls.length).toBe(callsAfterTerminal);
  });

  it('redirects to /setup/credentials after the completion grace delay (Req 11.4)', async () => {
    getRestoreStatusMock.mockResolvedValue(
      makeRecord({
        phase: 'finalize',
        status: 'completed',
        steps: [step('finalize', 'Restore complete')],
        liveDataChanged: true,
      }),
    );

    const wrapper = mount(RestoreProgress);
    await flushPromises();

    // Completed outcome UI explains that credentials are never stored in a
    // backup and the operator must set up a new administrator account.
    const completed = get(wrapper, 'restore-completed');
    expect(completed.text()).toContain('administrator credentials are never stored in a backup');

    // Not redirected yet — the view waits out the grace delay.
    expect(replaceMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(COMPLETE_REDIRECT_MS);
    await flushPromises();

    expect(replaceMock).toHaveBeenCalledWith('/setup/credentials');
  });

  it('renders the failing phase, live-data state, and safety snapshot path on failure', async () => {
    getRestoreStatusMock.mockResolvedValue(
      makeRecord({
        phase: 'apply',
        status: 'failed',
        steps: [step('apply', 'Applying restore')],
        error: 'apply transaction rolled back',
        liveDataChanged: false,
        safetySnapshotPath: '/data/snapshots/pre-restore-123.tar',
      }),
    );

    const wrapper = mount(RestoreProgress);
    await flushPromises();

    const failed = get(wrapper, 'restore-failed');
    expect(failed.text()).toContain('apply');
    expect(failed.text()).toContain('apply transaction rolled back');

    expect(get(wrapper, 'restore-live-data').text()).toContain('was not changed');
    expect(get(wrapper, 'restore-safety-snapshot').text()).toContain(
      '/data/snapshots/pre-restore-123.tar',
    );

    // A failed job is terminal: no redirect to the credentials page.
    await vi.advanceTimersByTimeAsync(COMPLETE_REDIRECT_MS);
    await flushPromises();
    expect(replaceMock).not.toHaveBeenCalled();
    expect(find(wrapper, 'restore-completed').exists()).toBe(false);
  });
});
