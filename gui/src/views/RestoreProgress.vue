<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getRestoreStatus, ApiError, type RestoreJobRecord, type RestoreStatus } from '../api';

const route = useRoute();
const router = useRouter();

const jobId = computed(() => String(route.params.jobId ?? ''));

const POLL_INTERVAL_MS = 1000;
// After a successful restore, give the user a moment to read the message before
// sending them to the credentials page. A backup never carries the admin
// password, so the operator sets a fresh username/password there.
const COMPLETE_REDIRECT_MS = 4000;

const job = ref<RestoreJobRecord | null>(null);
const loadError = ref('');

let pollTimer: ReturnType<typeof setInterval> | null = null;
let redirectTimer: ReturnType<typeof setTimeout> | null = null;

const status = computed<RestoreStatus | null>(() => job.value?.status ?? null);
const isTerminal = computed(
  () =>
    status.value === 'completed' ||
    status.value === 'failed' ||
    status.value === 'needs-confirmation',
);

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function poll() {
  const id = jobId.value;
  if (!id) {
    loadError.value = 'Missing restore job id.';
    stopPolling();
    return;
  }
  try {
    const record = await getRestoreStatus(id);
    job.value = record;
    loadError.value = '';
    if (
      record.status === 'completed' ||
      record.status === 'failed' ||
      record.status === 'needs-confirmation'
    ) {
      stopPolling();
      if (record.status === 'completed' && redirectTimer === null) {
        redirectTimer = setTimeout(() => {
          void router.replace('/setup/credentials');
        }, COMPLETE_REDIRECT_MS);
      }
    }
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      loadError.value = body?.error ?? `Failed to load restore status (${err.status})`;
      // A 404 means the job id is unknown — no point in polling further.
      if (err.status === 404) stopPolling();
    } else {
      loadError.value = 'An unexpected error occurred while polling restore status';
    }
  }
}

function goToCredentials() {
  if (redirectTimer !== null) {
    clearTimeout(redirectTimer);
    redirectTimer = null;
  }
  void router.replace('/setup/credentials');
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString();
}

onMounted(() => {
  void poll();
  pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);
});

onUnmounted(() => {
  stopPolling();
  if (redirectTimer !== null) {
    clearTimeout(redirectTimer);
    redirectTimer = null;
  }
});
</script>

<template>
  <div class="restore-page">
    <div class="restore-card">
      <h1 class="restore-title">Restoring from backup</h1>

      <div v-if="loadError" class="error-msg" data-testid="restore-load-error">
        {{ loadError }}
      </div>

      <template v-if="job">
        <div
          class="status-banner"
          :class="`status-banner--${job.status}`"
          data-testid="restore-status"
        >
          <span class="status-label">Status</span>
          <span class="status-value">{{ job.status }}</span>
          <span v-if="!isTerminal" class="status-phase">· {{ job.phase }}</span>
        </div>

        <!-- Ordered progress log, rendered as a terminal-style transcript -->
        <pre class="log" data-testid="restore-log"><code
          v-for="(step, i) in job.steps"
          :key="i"
          class="log-line"
        >{{ formatTime(step.at) }}  [{{ step.phase }}]  {{ step.message }}
</code></pre>

        <!-- Completed -->
        <div
          v-if="job.status === 'completed'"
          class="outcome outcome--ok"
          data-testid="restore-completed"
        >
          <p class="outcome-title">Restore completed.</p>
          <p class="outcome-text">
            For security, administrator credentials are never stored in a backup. Set an
            administrator username and password to sign back in.
          </p>
          <p
            v-if="job.strippedSecretFields && job.strippedSecretFields.length > 0"
            class="outcome-text outcome-warn"
            data-testid="restore-stripped-secrets"
          >
            This backup was created with widget credentials removed. Re-enter the API keys, tokens,
            or private calendar URLs for {{ job.strippedSecretFields.length }} widget(s) from the
            widgets page.
          </p>
          <button
            type="button"
            class="btn"
            data-testid="restore-set-credentials"
            @click="goToCredentials"
          >
            Set credentials
          </button>
        </div>

        <!-- Failed -->
        <div
          v-else-if="job.status === 'failed'"
          class="outcome outcome--fail"
          data-testid="restore-failed"
        >
          <p class="outcome-title">Restore failed.</p>
          <p class="outcome-text">
            Failed during the <strong>{{ job.phase }}</strong> phase.
          </p>
          <p v-if="job.error" class="outcome-text outcome-error">{{ job.error }}</p>
          <p class="outcome-text" data-testid="restore-live-data">
            Live data
            <strong>{{ job.liveDataChanged ? 'was changed' : 'was not changed' }}</strong>
            by this attempt.
          </p>
          <p
            v-if="job.safetySnapshotPath"
            class="outcome-text"
            data-testid="restore-safety-snapshot"
          >
            A pre-restore safety snapshot was saved at
            <code class="snapshot-path">{{ job.safetySnapshotPath }}</code
            >.
          </p>
        </div>

        <!-- Awaiting partial-restore confirmation (older backup) -->
        <div
          v-else-if="job.status === 'needs-confirmation'"
          class="outcome outcome--fail"
          data-testid="restore-needs-confirmation"
        >
          <p class="outcome-title">Older backup — awaiting confirmation.</p>
          <p class="outcome-text">
            This backup is an older format and
            <strong>{{ job.skipped?.length ?? 0 }}</strong> item(s) cannot be migrated. No live
            data has been changed. Return to the restore screen to choose a partial restore or
            abort.
          </p>
          <ul v-if="job.skipped?.length" class="skip-list" data-testid="restore-skipped">
            <li v-for="(item, i) in job.skipped" :key="i">{{ item.label }} — {{ item.reason }}</li>
          </ul>
        </div>

        <!-- Running -->
        <div v-else class="outcome outcome--running" data-testid="restore-running">
          <p class="outcome-text">Restore in progress — this page updates automatically.</p>
        </div>
      </template>

      <div v-else-if="!loadError" class="outcome outcome--running">
        <p class="outcome-text">Loading restore status...</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.restore-page {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  min-height: 100vh;
  min-height: 100dvh;
  padding: var(--space-4);
  background: var(--color-bg);
  overflow-y: auto;
}

.restore-card {
  width: 100%;
  max-width: 720px;
  margin-top: var(--space-6);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-6);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
}

.restore-title {
  font-size: var(--font-lg);
  font-weight: 600;
  margin-bottom: var(--space-4);
}

.status-banner {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  margin-bottom: var(--space-4);
}

.status-label {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.status-value {
  font-weight: 600;
  text-transform: capitalize;
}

.status-phase {
  color: var(--color-text-muted);
  font-size: var(--font-sm);
}

.status-banner--completed {
  border-color: var(--color-success);
}

.status-banner--failed {
  border-color: var(--color-danger);
}

.log {
  background: #0f172a;
  color: #e2e8f0;
  border-radius: var(--radius-md);
  padding: var(--space-3);
  margin-bottom: var(--space-4);
  max-height: 320px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--font-sm);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.log-line {
  display: block;
  font-family: inherit;
}

.outcome {
  padding: var(--space-4);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
}

.outcome--ok {
  border-color: var(--color-success);
}

.outcome--fail {
  border-color: var(--color-danger);
}

.outcome-title {
  font-weight: 600;
  margin-bottom: var(--space-2);
}

.outcome-text {
  font-size: var(--font-sm);
  color: var(--color-text);
  margin-bottom: var(--space-2);
}

.outcome-error {
  color: var(--color-danger);
}

.outcome-warn {
  color: var(--color-warning);
}

.skip-list {
  margin: var(--space-2) 0 0;
  padding-left: var(--space-4);
  font-size: var(--font-sm);
  color: var(--color-text);
}

.skip-list li {
  margin-bottom: var(--space-1);
}

.snapshot-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  background: var(--color-surface-alt);
  padding: 0.1rem 0.35rem;
  border-radius: var(--radius-sm);
  word-break: break-all;
}

.btn {
  margin-top: var(--space-2);
}
</style>
