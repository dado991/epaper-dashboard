<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  postSetup,
  startRestore,
  getRestoreStatus,
  ApiError,
  type RestoreJobRecord,
} from '../api';
import { AppSegmented, AppCombobox } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const router = useRouter();
const { confirm } = useConfirmDialog();

// First-run choice: start a fresh install (the existing setup form) or restore
// from a backup archive. Defaults to 'new' so the setup form is present on
// mount; a toggle at the top of the card switches between the two paths
// (Req 14.1).
type SetupMode = 'new' | 'restore';
const mode = ref<SetupMode>('new');

// --- Restore-from-backup sub-form state ---
const restoreFile = ref<File | null>(null);
// Checked (default) = strict; unchecked = best-effort (missing images are warnings).
const requireAllAssets = ref(true);
const restoreError = ref('');
const restoreSubmitting = ref(false);

function onRestoreFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  restoreFile.value = input.files?.[0] ?? null;
}

async function handleRestore() {
  restoreError.value = '';
  const file = restoreFile.value;
  if (!file) {
    restoreError.value = 'Select a backup file to restore';
    return;
  }

  restoreSubmitting.value = true;
  try {
    // An older backup that can only be partially migrated pauses the job at
    // `needs-confirmation` (no live data touched) so we can show what would be
    // dropped and let the operator proceed with a partial restore or abort.
    const { jobId } = await startRestore(file, !requireAllAssets.value);
    const settled = await waitForDecisionPoint(jobId);

    if (settled?.status === 'needs-confirmation') {
      const proceed = await confirmPartialRestore(settled);
      if (!proceed) {
        restoreError.value =
          'Restore aborted. No data was changed. The backup is an older format and ' +
          'some items could not be migrated.';
        return;
      }
      const confirmedRun = await startRestore(file, !requireAllAssets.value, true);
      await router.push('/restore/' + confirmedRun.jobId);
      return;
    }

    await router.push('/restore/' + jobId);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      restoreError.value = body?.error ?? `Restore failed to start (${err.status})`;
    } else {
      restoreError.value = 'An unexpected error occurred';
    }
  } finally {
    restoreSubmitting.value = false;
  }
}

/**
 * The restore phases that run BEFORE any live data is mutated. While the job is
 * still in one of these, `needs-confirmation` (older backup, partial migration)
 * can still arise and must be resolved inline here. Once the job advances past
 * them (into `quiesce`/`apply`/`finalize`/…), we hand off to the live progress
 * page rather than keep blocking the button.
 */
const PRE_DECISION_PHASES = new Set(['validate', 'transform']);

/**
 * Polls a freshly-started restore job only until it reaches its decision point:
 * either it pauses at `needs-confirmation` (older backup — handled inline), or
 * it advances past the pre-mutation phases (so we can navigate to the live
 * progress page immediately, which then streams the step log).
 *
 * This intentionally does NOT wait for the whole restore to finish — the
 * regenerate/apply phases can take many seconds (preview rendering), and the
 * caller should navigate to the auto-updating progress view instead of sitting
 * on "Starting restore...". A short deadline guards against a stalled poll.
 */
async function waitForDecisionPoint(jobId: string): Promise<RestoreJobRecord | null> {
  const DEADLINE_MS = 15_000;
  const INTERVAL_MS = 250;
  const start = Date.now();
  for (;;) {
    let record: RestoreJobRecord;
    try {
      record = await getRestoreStatus(jobId);
    } catch {
      return null;
    }
    // Terminal, or paused awaiting the partial-restore decision → return now.
    if (record.status !== 'running') {
      return record;
    }
    // Still running but past the pre-mutation phases → hand off to the progress
    // page; `needs-confirmation` can no longer occur from here.
    if (!PRE_DECISION_PHASES.has(record.phase)) {
      return record;
    }
    if (Date.now() - start > DEADLINE_MS) {
      return record;
    }
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
  }
}

/**
 * Presents the skipped-rows report from an older backup and asks the operator
 * to proceed with a partial restore or abort. Returns true to proceed.
 */
function confirmPartialRestore(job: RestoreJobRecord): Promise<boolean> {
  const skipped = job.skipped ?? [];
  const MAX_LINES = 10;
  const lines = skipped.slice(0, MAX_LINES).map((s) => `• ${s.label} — ${s.reason}`);
  const more = skipped.length > MAX_LINES ? `\n…and ${skipped.length - MAX_LINES} more.` : '';
  return confirm({
    title: 'Older backup — partial restore?',
    message:
      `This backup is an older format. ${skipped.length} item(s) cannot be migrated to the ` +
      `current version and will be SKIPPED if you proceed:\n\n${lines.join('\n')}${more}\n\n` +
      `Proceed with a partial restore, or abort?`,
    confirmLabel: 'Restore what is possible',
    cancelLabel: 'Abort',
    variant: 'danger',
  });
}

const unitSystemOptions: SegmentedOption<string>[] = [
  { value: 'metric', label: 'Metric' },
  { value: 'imperial', label: 'Imperial' },
];

const languageOptions: SegmentedOption<string>[] = [
  { value: 'en', label: 'English' },
  { value: 'it', label: 'Italiano' },
];

const localeOptions: SegmentedOption<string>[] = [
  { value: 'en', label: 'English (en)' },
  { value: 'it', label: 'Italiano (it)' },
];

const username = ref('');
const password = ref('');
const passwordConfirm = ref('');
const timezone = ref(Intl.DateTimeFormat().resolvedOptions().timeZone);
const unitSystem = ref('metric');
// Language/locale apply to widget (rendered device) content only, not the admin UI.
const language = ref('en');
const locale = ref('en');
const error = ref('');
const submitting = ref(false);

// Generate timezone options with GMT offset
const timezoneOptions: { value: string; label: string }[] = (() => {
  let zones: string[];
  try {
    zones = Intl.supportedValuesOf('timeZone');
  } catch {
    zones = [
      'UTC',
      'Europe/Rome',
      'Europe/London',
      'America/New_York',
      'America/Los_Angeles',
      'Asia/Tokyo',
    ];
  }

  const now = Date.now();

  return zones.map((tz) => {
    let offset = '';
    try {
      // Format a date in the target timezone to extract the UTC offset
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        timeZoneName: 'shortOffset',
      }).formatToParts(now);
      const tzPart = parts.find((p) => p.type === 'timeZoneName');
      if (tzPart) {
        // Normalise "GMT" alone to "GMT+0"
        offset = tzPart.value === 'GMT' ? 'GMT+0' : tzPart.value;
      }
    } catch {
      // Fallback: no offset shown
    }
    return {
      value: tz,
      label: offset ? `${tz} (${offset})` : tz,
    };
  });
})();

async function handleSubmit() {
  error.value = '';

  if (!username.value.trim()) {
    error.value = 'Username is required';
    return;
  }
  if (password.value.length < 8) {
    error.value = 'Password must be at least 8 characters';
    return;
  }
  if (password.value !== passwordConfirm.value) {
    error.value = 'Passwords do not match';
    return;
  }

  submitting.value = true;
  try {
    await postSetup({
      username: username.value.trim(),
      password: password.value,
      timezone: timezone.value,
      unitSystem: unitSystem.value,
      language: language.value,
      locale: locale.value,
    });
    await router.replace('/login');
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Setup failed (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="setup-page">
    <div class="setup-card">
      <div class="setup-header">
        <img src="/favicon.svg" alt="ePaper Dashboard" class="setup-logo" />
        <h1 class="setup-title">ePaper Dashboard</h1>
        <p class="setup-subtitle">
          {{
            mode === 'restore'
              ? 'Restore your installation from a backup archive.'
              : 'Configure your admin account to get started.'
          }}
        </p>
      </div>

      <!-- First-run choice: new install vs restore from backup (Req 14.1). -->
      <div class="mode-choice" role="group" aria-label="Setup type">
        <button
          type="button"
          class="mode-btn"
          :class="{ 'mode-btn--active': mode === 'new' }"
          :aria-pressed="mode === 'new'"
          data-testid="setup-mode-new"
          @click="mode = 'new'"
        >
          New install
        </button>
        <button
          type="button"
          class="mode-btn"
          :class="{ 'mode-btn--active': mode === 'restore' }"
          :aria-pressed="mode === 'restore'"
          data-testid="setup-mode-restore"
          @click="mode = 'restore'"
        >
          Restore from backup
        </button>
      </div>

      <!-- Restore-from-backup sub-form (Req 14.2, 14.6). -->
      <form
        v-if="mode === 'restore'"
        data-testid="setup-restore-form"
        @submit.prevent="handleRestore"
      >
        <div v-if="restoreError" class="error-msg">{{ restoreError }}</div>

        <div class="form-group">
          <label for="restore-file">Backup archive</label>
          <input
            id="restore-file"
            type="file"
            accept=".zip,application/zip"
            data-testid="setup-restore-file"
            @change="onRestoreFileChange"
          />
        </div>

        <div class="form-group">
          <label class="checkbox-label">
            <input v-model="requireAllAssets" type="checkbox" data-testid="setup-restore-lenient" />
            <span>Require all widget images</span>
          </label>
          <p class="field-hint">
            Uncheck to restore anyway when some widget images are missing (best-effort).
          </p>
        </div>

        <button
          type="submit"
          class="btn setup-btn"
          :disabled="restoreSubmitting || !restoreFile"
          data-testid="setup-restore-submit"
        >
          {{ restoreSubmitting ? 'Starting restore...' : 'Restore from backup' }}
        </button>
      </form>

      <form v-else @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg">{{ error }}</div>

        <div class="form-group">
          <label for="username">Username</label>
          <input
            id="username"
            v-model="username"
            type="text"
            autocomplete="username"
            placeholder="Choose a username"
            data-testid="setup-username"
          />
        </div>

        <div class="form-group">
          <label for="password">Password</label>
          <input
            id="password"
            v-model="password"
            type="password"
            autocomplete="new-password"
            placeholder="At least 8 characters"
            data-testid="setup-password"
          />
        </div>

        <div class="form-group">
          <label for="password-confirm">Confirm Password</label>
          <input
            id="password-confirm"
            v-model="passwordConfirm"
            type="password"
            autocomplete="new-password"
            placeholder="Re-enter your password"
            data-testid="setup-password-confirm"
          />
        </div>

        <div class="form-group">
          <label id="setup-timezone-label">Timezone</label>
          <AppCombobox
            v-model="timezone"
            :options="timezoneOptions"
            placeholder="Search timezone..."
            data-testid="setup-timezone"
          />
        </div>

        <div class="form-group">
          <label id="setup-unit-system-label">Unit System</label>
          <AppSegmented
            v-model="unitSystem"
            :options="unitSystemOptions"
            aria-label="Unit System"
            data-testid="setup-unit-system"
          />
        </div>

        <div class="form-group">
          <label id="setup-language-label">Widget Language</label>
          <AppSegmented
            v-model="language"
            :options="languageOptions"
            aria-label="Widget Language"
            data-testid="setup-language"
          />
        </div>

        <div class="form-group">
          <label id="setup-locale-label">Widget Locale</label>
          <AppSegmented
            v-model="locale"
            :options="localeOptions"
            aria-label="Widget Locale"
            data-testid="setup-locale"
          />
          <p class="field-hint" data-testid="setup-localization-note">
            Language and locale apply to widget content on rendered dashboards only (labels, dates,
            and number formatting). They do not change the admin interface language.
          </p>
        </div>

        <button
          type="submit"
          class="btn setup-btn"
          :disabled="submitting"
          data-testid="setup-submit"
        >
          {{ submitting ? 'Setting up...' : 'Complete Setup' }}
        </button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.setup-page {
  display: flex;
  align-items: center;
  justify-content: center;
  /*
   * The page itself must own the scroll: `body` has `overflow: hidden`, so this
   * container is the only scrollable ancestor. Use `height` (not `min-height`)
   * with `overflow-y: auto` so it scrolls when the form is taller than the
   * viewport instead of growing off-screen and hiding the submit button.
   * `100dvh` tracks the *visible* viewport, accounting for mobile browser
   * chrome (address/toolbar), with a `100vh` fallback for older browsers.
   */
  height: 100vh;
  height: 100dvh;
  padding: var(--space-4);
  background: var(--color-bg);
  overflow-y: auto;
}

/*
 * When the card is taller than the viewport, `align-items: center` would clip
 * the top of the card and make it unreachable. Switching to flex-start once the
 * content overflows keeps the whole form scrollable.
 */
@media (max-height: 700px) {
  .setup-page {
    align-items: flex-start;
  }
}

.setup-card {
  width: 100%;
  max-width: 400px;
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  padding: var(--space-6);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
}

.setup-header {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-bottom: 1.75rem;
}

.setup-logo {
  width: 48px;
  height: 48px;
  margin-bottom: 0.75rem;
}

.setup-title {
  font-size: var(--font-lg);
  font-weight: 600;
  color: var(--color-text);
  margin: 0;
}

.setup-subtitle {
  margin-top: var(--space-2);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
}

.mode-choice {
  display: flex;
  gap: var(--space-2);
  margin-bottom: var(--space-5);
}

.mode-btn {
  flex: 1;
  padding: 0.55rem 0.75rem;
  font-size: var(--font-sm);
  font-weight: 500;
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  cursor: pointer;
}

.mode-btn--active {
  color: var(--color-primary-contrast, #fff);
  background: var(--color-primary);
  border-color: var(--color-primary);
}

.checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-sm);
  cursor: pointer;
}

/* Override the global `.form-group input` rule (width:100%; min-height:44px)
   so the checkbox stays a normal, compact inline control. */
.checkbox-label input[type='checkbox'] {
  width: auto;
  min-width: 0;
  min-height: 0;
  height: 1rem;
  flex: none;
  margin: 0;
}

.field-hint {
  margin-top: 0.4rem;
  font-size: var(--font-xs);
  line-height: 1.35;
  color: var(--color-text-muted);
}

.setup-btn {
  width: 100%;
  margin-top: 0.5rem;
  padding: 0.6rem 1rem;
}
</style>
