<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import {
  getSettings,
  updateSettings,
  updateCredentials,
  getMe,
  downloadBackup,
  startRestore,
  getRestoreStatus,
  ApiError,
  type RestoreJobRecord,
  type SettingsView,
  type SecretMode,
} from '../api';
import { AppSegmented, AppCombobox } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconSun, IconMoon } from '../components/icons';
import { useTheme } from '../composables/useTheme';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const { applyTheme } = useTheme();
const router = useRouter();
const { confirm } = useConfirmDialog();

const themeOptions: SegmentedOption<SettingsView['theme']>[] = [
  { value: 'light', label: 'Light', icon: IconSun },
  { value: 'dark', label: 'Dark', icon: IconMoon },
];

const unitSystemOptions: SegmentedOption<SettingsView['unitSystem']>[] = [
  { value: 'metric', label: 'Metric' },
  { value: 'imperial', label: 'Imperial' },
];

const languageOptions: SegmentedOption<SettingsView['language']>[] = [
  { value: 'en', label: 'English' },
  { value: 'it', label: 'Italian' },
];

const localeOptions: SegmentedOption<SettingsView['locale']>[] = [
  { value: 'en', label: 'English (en)' },
  { value: 'it', label: 'Italian (it)' },
];

// Event retention keeps its numeric value contract (12/24/72/168 hours);
// AppSegmented renders labeled discrete stops (design §4).
const eventRetentionOptions: SegmentedOption<number>[] = [
  { value: 12, label: '12h' },
  { value: 24, label: '24h' },
  { value: 72, label: '3d' },
  { value: 168, label: '7d' },
];

// --- Global Settings section ---
const timezone = ref('');
const unitSystem = ref<SettingsView['unitSystem']>('metric');
const language = ref<SettingsView['language']>('en');
const locale = ref<SettingsView['locale']>('en');
const eventRetentionHours = ref<number>(72);
const theme = ref<SettingsView['theme']>('light');

// Generate timezone options with GMT offset
const baseTimezoneOptions: { value: string; label: string }[] = (() => {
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

// Ensure the currently stored timezone is always selectable, even if it is not
// one of the IANA-derived options (e.g. a legacy or unusual value).
const timezoneOptions = computed(() => {
  const current = timezone.value;
  if (current && !baseTimezoneOptions.some((tz) => tz.value === current)) {
    return [{ value: current, label: current }, ...baseTimezoneOptions];
  }
  return baseTimezoneOptions;
});

// Snapshot of the last loaded/saved values, used to compute the dirty flag and
// to build a partial update of only the changed fields.
const loaded = ref<SettingsView | null>(null);

const loading = ref(true);
const loadError = ref('');
const notInitialized = ref(false);

const saving = ref(false);
const saveError = ref('');
const saveSuccess = ref(false);

const dirty = computed(() => {
  const snapshot = loaded.value;
  if (!snapshot) return false;
  return (
    timezone.value.trim() !== snapshot.timezone ||
    unitSystem.value !== snapshot.unitSystem ||
    language.value !== snapshot.language ||
    locale.value !== snapshot.locale ||
    eventRetentionHours.value !== snapshot.eventRetentionHours ||
    theme.value !== snapshot.theme
  );
});

function applySnapshot(settings: SettingsView) {
  loaded.value = settings;
  timezone.value = settings.timezone;
  unitSystem.value = settings.unitSystem;
  language.value = settings.language;
  locale.value = settings.locale;
  eventRetentionHours.value = settings.eventRetentionHours;
  theme.value = settings.theme;
}

// Update the pending theme value on change (Req 2.2). The selection is reflected
// by the segmented control and marks the form dirty; the theme is not applied
// live — it takes effect only after a successful save (see handleSaveSettings).
function handleThemeChange(selected: SettingsView['theme']) {
  theme.value = selected;
}

async function loadSettings() {
  loading.value = true;
  loadError.value = '';
  notInitialized.value = false;
  try {
    const settings = await getSettings();
    applySnapshot(settings);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      notInitialized.value = true;
    } else {
      loadError.value = 'Failed to load settings';
    }
  } finally {
    loading.value = false;
  }
}

onMounted(loadSettings);

async function handleSaveSettings() {
  if (saving.value || !dirty.value) return;
  saveError.value = '';
  saveSuccess.value = false;
  saving.value = true;
  try {
    const snapshot = loaded.value;
    const patch: Partial<SettingsView> = {};
    const trimmedTimezone = timezone.value.trim();
    if (!snapshot || trimmedTimezone !== snapshot.timezone) patch.timezone = trimmedTimezone;
    if (!snapshot || unitSystem.value !== snapshot.unitSystem) patch.unitSystem = unitSystem.value;
    if (!snapshot || language.value !== snapshot.language) patch.language = language.value;
    if (!snapshot || locale.value !== snapshot.locale) patch.locale = locale.value;
    if (!snapshot || eventRetentionHours.value !== snapshot.eventRetentionHours)
      patch.eventRetentionHours = eventRetentionHours.value;
    if (!snapshot || theme.value !== snapshot.theme) patch.theme = theme.value;

    const updated = await updateSettings(patch);
    applySnapshot(updated);
    // Apply the theme only after a successful save (no live preview), using the
    // value from the returned snapshot for correctness (Req 2.2/2.3).
    applyTheme(updated.theme);
    saveSuccess.value = true;
    setTimeout(() => (saveSuccess.value = false), 3000);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      saveError.value = body?.error ?? `Failed to save settings (${err.status})`;
    } else {
      saveError.value = 'An unexpected error occurred';
    }
  } finally {
    saving.value = false;
  }
}

// --- Credentials section (independent of Global Settings) ---
const MIN_PASSWORD_LENGTH = 8;

const username = ref('');
const newPassword = ref('');
const newPasswordConfirm = ref('');

// Snapshot of the current username, used to detect a username change and to
// reflect the saved value after a successful update.
const currentUsername = ref('');

const credSaving = ref(false);
const credError = ref('');
const credSuccess = ref(false);

async function loadCurrentUsername() {
  try {
    const me = await getMe();
    currentUsername.value = me.username;
    username.value = me.username;
  } catch {
    // If the current username can't be loaded, leave the field editable and
    // empty; a successful update will establish the snapshot. This failure must
    // not affect the Global Settings section.
  }
}

onMounted(loadCurrentUsername);

function clearPasswordFields() {
  newPassword.value = '';
  newPasswordConfirm.value = '';
}

async function handleSaveCredentials() {
  if (credSaving.value) return;
  credError.value = '';
  credSuccess.value = false;

  const trimmedUsername = username.value.trim();
  const patch: { username?: string; password?: string } = {};

  // Only include the username when it actually changed and is non-empty.
  if (trimmedUsername.length > 0 && trimmedUsername !== currentUsername.value) {
    patch.username = trimmedUsername;
  }

  // Only include the password when one was entered.
  const wantsPasswordChange = newPassword.value.length > 0 || newPasswordConfirm.value.length > 0;
  if (wantsPasswordChange) {
    if (newPassword.value !== newPasswordConfirm.value) {
      // Client-side mismatch blocks the API call entirely (Req 6.5).
      credError.value = 'New password and confirmation do not match';
      clearPasswordFields();
      return;
    }
    if (newPassword.value.length < MIN_PASSWORD_LENGTH) {
      credError.value = `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
      clearPasswordFields();
      return;
    }
    patch.password = newPassword.value;
  }

  if (patch.username === undefined && patch.password === undefined) {
    credError.value = 'Enter a new username or password to update.';
    clearPasswordFields();
    return;
  }

  credSaving.value = true;
  try {
    const result = await updateCredentials(patch);
    currentUsername.value = result.username;
    username.value = result.username;
    credSuccess.value = true;
    setTimeout(() => (credSuccess.value = false), 3000);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      credError.value = body?.error ?? `Failed to update credentials (${err.status})`;
    } else {
      credError.value = 'An unexpected error occurred';
    }
  } finally {
    // Clear password fields after every attempt (Req 8.5).
    clearPasswordFields();
    credSaving.value = false;
  }
}

// --- Backup & Restore section (independent of the sections above) ---

// Download backup (Req 14.3, 14.4).
const downloading = ref(false);
const backupError = ref('');
// Secret-handling mode for the download. 'strip' (default) removes provider
// credentials; 'encrypt' protects them behind a passphrase; 'include' keeps
// them in clear text (warned about in the UI).
const backupSecretMode = ref<SecretMode>('strip');
const backupPassphrase = ref('');

async function handleDownloadBackup() {
  if (downloading.value) return;
  backupError.value = '';

  // An encrypted backup needs a passphrase before we hit the network.
  if (backupSecretMode.value === 'encrypt' && backupPassphrase.value.length === 0) {
    backupError.value = 'Enter a passphrase to encrypt the backup';
    return;
  }

  downloading.value = true;
  try {
    const { blob, filename } = await downloadBackup({
      secretMode: backupSecretMode.value,
      passphrase: backupSecretMode.value === 'encrypt' ? backupPassphrase.value : undefined,
    });
    // Trigger a browser download of the returned archive via a temporary
    // object URL + anchor, then revoke the URL to release the blob. The
    // filename is the server's timestamped name so backups are distinguishable.
    const url = URL.createObjectURL(blob);
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      backupError.value = body?.error ?? `Failed to download backup (${err.status})`;
    } else {
      backupError.value = 'An unexpected error occurred';
    }
  } finally {
    downloading.value = false;
  }
}

// Restore from backup (Req 14.4, 14.5, 14.6, 14.8).
const restoreFile = ref<File | null>(null);
// Checked (default) = strict: fail if any referenced widget image is missing.
// Unchecked = best-effort: restore anyway, treating missing images as warnings.
const requireAllAssets = ref(true);
const restoreError = ref('');
const restoreSubmitting = ref(false);
// Passphrase for restoring an encrypted backup. Left blank for strip/include
// archives; the backend reports a decryption error if it's wrong/missing.
const restorePassphrase = ref('');

function onRestoreFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  restoreFile.value = input.files?.[0] ?? null;
}

async function handleRestore() {
  if (restoreSubmitting.value) return;
  restoreError.value = '';
  const file = restoreFile.value;
  if (!file) {
    restoreError.value = 'Select a backup file to restore';
    return;
  }

  // Require an explicit overwrite confirmation before starting — a restore
  // replaces all existing data (Req 14.5).
  const confirmed = await confirm({
    title: 'Restore from backup?',
    message:
      'Restoring overwrites all current data — devices, dashboards, widgets, settings, and ' +
      'credentials are replaced with the contents of the backup. This cannot be undone. Continue?',
    confirmLabel: 'Restore',
    cancelLabel: 'Cancel',
    variant: 'danger',
  });
  if (!confirmed) return;

  restoreSubmitting.value = true;
  try {
    // Start the restore. For a current-format backup this proceeds straight to
    // the progress page. For an OLDER backup that can only be partially
    // migrated, the job pauses at `needs-confirmation` without mutating any
    // live data — we surface what would be dropped and let the operator choose
    // a partial restore or abort (re-starting with confirmPartial on proceed).
    const passphrase = restorePassphrase.value.length > 0 ? restorePassphrase.value : undefined;
    const { jobId } = await startRestore(file, !requireAllAssets.value, false, passphrase);
    const settled = await waitForDecisionPoint(jobId);

    if (settled?.status === 'needs-confirmation') {
      const proceed = await confirmPartialRestore(settled);
      if (!proceed) {
        // Abort: nothing was changed. Leave the user on the settings page.
        restoreError.value =
          'Restore aborted. No data was changed. The backup is an older format and ' +
          'some items could not be migrated.';
        return;
      }
      // Operator accepted a partial restore — re-run with confirmPartial set.
      const confirmedRun = await startRestore(file, !requireAllAssets.value, true, passphrase);
      await router.push('/restore/' + confirmedRun.jobId);
      return;
    }

    // Running / completed / failed — follow progress on the dedicated page.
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
 * can still arise and is resolved inline here. Once the job advances past them,
 * we hand off to the live progress page instead of blocking the button.
 */
const PRE_DECISION_PHASES = new Set(['validate', 'transform']);

/**
 * Polls a freshly-started restore job only until its decision point: it either
 * pauses at `needs-confirmation` (older backup — resolved inline), reaches a
 * terminal status, or advances past the pre-mutation phases (so the caller can
 * navigate to the auto-updating progress page). Returns the settled record, or
 * `null` if polling could not resolve.
 *
 * It intentionally does NOT wait for the whole restore to finish — the
 * apply/regenerate phases can take many seconds (preview rendering), so the
 * caller follows progress on the dedicated page rather than sitting on
 * "Starting restore...". A short deadline guards a stalled poll.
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
    // Running but past the pre-mutation phases → hand off to the progress page.
    if (!PRE_DECISION_PHASES.has(record.phase)) {
      return record;
    }
    if (Date.now() - start > DEADLINE_MS) {
      // Fall back to the progress page rather than block indefinitely.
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
      `Everything else will be restored (this still overwrites all current data). ` +
      `Proceed with a partial restore, or abort?`,
    confirmLabel: 'Restore what is possible',
    cancelLabel: 'Abort',
    variant: 'danger',
  });
}
</script>

<template>
  <div class="container">
    <h1>Settings</h1>

    <div v-if="loading">Loading...</div>

    <div v-else-if="notInitialized" class="error-msg" data-testid="settings-not-initialized">
      Settings have not been initialized yet. Complete first-run setup before configuring the
      application.
    </div>

    <div v-else-if="loadError">
      <div class="error-msg">{{ loadError }}</div>
      <button type="button" class="btn" @click="loadSettings" data-testid="settings-retry">
        Retry
      </button>
    </div>

    <template v-else>
      <!-- Global Settings section -->
      <section class="section">
        <h2 class="section-title">Global Settings</h2>
        <p class="section-help">Configuration that applies across the application.</p>

        <div v-if="saveError" class="error-msg" data-testid="settings-save-error">
          {{ saveError }}
        </div>

        <form @submit.prevent="handleSaveSettings">
          <div class="form-grid">
            <div class="form-group">
              <label id="settings-theme-label">Theme</label>
              <AppSegmented
                :model-value="theme"
                :options="themeOptions"
                aria-label="Theme"
                data-testid="settings-theme"
                @update:model-value="handleThemeChange"
              />
            </div>

            <div class="form-group">
              <label id="settings-timezone-label">Timezone</label>
              <AppCombobox
                v-model="timezone"
                :options="timezoneOptions"
                placeholder="Search timezone..."
                data-testid="settings-timezone"
              />
            </div>

            <div class="form-group">
              <label id="settings-unit-system-label">Unit System</label>
              <AppSegmented
                v-model="unitSystem"
                :options="unitSystemOptions"
                aria-label="Unit System"
                data-testid="settings-unit-system"
              />
            </div>

            <div class="form-group">
              <label id="settings-event-retention-label">Event retention</label>
              <AppSegmented
                v-model="eventRetentionHours"
                :options="eventRetentionOptions"
                aria-label="Event retention"
                data-testid="settings-event-retention"
              />
              <p class="section-help">How long trace events are kept before automatic pruning.</p>
            </div>
          </div>

          <div class="localization-group">
            <div class="form-grid">
              <div class="form-group">
                <label id="settings-language-label">Language</label>
                <AppSegmented
                  v-model="language"
                  :options="languageOptions"
                  aria-label="Language"
                  data-testid="settings-language"
                />
              </div>

              <div class="form-group">
                <label id="settings-locale-label">Locale</label>
                <AppSegmented
                  v-model="locale"
                  :options="localeOptions"
                  aria-label="Locale"
                  data-testid="settings-locale"
                />
              </div>
            </div>

            <p class="section-help localization-help" data-testid="localization-help">
              Language and locale apply to widget content on rendered dashboards only — labels,
              dates, and number formatting. They do not change the language of this admin interface,
              which stays in English.
            </p>
          </div>

          <div class="actions">
            <button
              type="submit"
              class="btn"
              :disabled="saving || !dirty"
              data-testid="settings-save"
            >
              {{ saving ? 'Saving...' : 'Save Changes' }}
            </button>
            <span v-if="saveSuccess" class="success-msg" data-testid="settings-save-success">
              Settings saved successfully.
            </span>
          </div>
        </form>
      </section>
    </template>

    <!-- Credentials section (independent of Global Settings) -->
    <section class="section">
      <h2 class="section-title">Credentials</h2>
      <p class="section-help">
        Change the administrator username and password. You stay signed in after saving.
      </p>

      <div v-if="credError" class="error-msg" data-testid="credentials-error">
        {{ credError }}
      </div>

      <form @submit.prevent="handleSaveCredentials">
        <div class="form-group">
          <label for="credentials-username">Username</label>
          <input
            id="credentials-username"
            v-model="username"
            type="text"
            autocomplete="username"
            data-testid="credentials-username"
          />
        </div>

        <div class="form-group">
          <label for="credentials-password">New Password</label>
          <input
            id="credentials-password"
            v-model="newPassword"
            type="password"
            autocomplete="new-password"
            placeholder="Leave blank to keep current password"
            data-testid="credentials-password"
          />
        </div>

        <div class="form-group">
          <label for="credentials-password-confirm">Confirm New Password</label>
          <input
            id="credentials-password-confirm"
            v-model="newPasswordConfirm"
            type="password"
            autocomplete="new-password"
            data-testid="credentials-password-confirm"
          />
        </div>

        <div class="actions">
          <button type="submit" class="btn" :disabled="credSaving" data-testid="credentials-save">
            {{ credSaving ? 'Saving...' : 'Update Credentials' }}
          </button>
          <span v-if="credSuccess" class="success-msg" data-testid="credentials-success">
            Credentials updated successfully.
          </span>
        </div>
      </form>
    </section>

    <!-- Backup & Restore section (always at the very bottom of the page) -->
    <section class="section">
      <h2 class="section-title">Backup &amp; Restore</h2>
      <p class="section-help">
        Download a full backup archive, or restore the installation from a backup. Restoring
        replaces all current data.
      </p>

      <div class="backup-group">
        <!-- Download (Req 14.3, 14.4) -->
        <div class="backup-row">
          <div class="backup-row__text">
            <h3 class="subsection-title">Download backup</h3>
            <p class="section-help backup-row__help">
              Exports all devices, dashboards, widgets, settings, and widget images as a single
              archive. The admin password and session secret are never included.
            </p>
          </div>
          <button
            type="button"
            class="btn"
            :disabled="downloading"
            data-testid="settings-download-backup"
            @click="handleDownloadBackup"
          >
            {{ downloading ? 'Preparing...' : 'Download backup' }}
          </button>
        </div>

        <!-- Secret-handling mode for the backup. -->
        <div class="form-group">
          <label for="settings-backup-secret-mode">Widget credentials</label>
          <select
            id="settings-backup-secret-mode"
            v-model="backupSecretMode"
            data-testid="settings-backup-secret-mode"
          >
            <option value="strip">Remove credentials (recommended)</option>
            <option value="encrypt">Encrypt with a passphrase</option>
            <option value="include">Include in clear text</option>
          </select>
          <p class="section-help">
            Widgets store API keys, tokens, and private calendar URLs. Choose how the backup handles
            them.
          </p>
        </div>

        <!-- Passphrase, only for the encrypt mode. -->
        <div v-if="backupSecretMode === 'encrypt'" class="form-group">
          <label for="settings-backup-passphrase">Encryption passphrase</label>
          <input
            id="settings-backup-passphrase"
            v-model="backupPassphrase"
            type="password"
            autocomplete="new-password"
            data-testid="settings-backup-passphrase"
          />
          <p class="section-help">
            You will need this exact passphrase to restore the backup. It cannot be recovered if
            lost.
          </p>
        </div>

        <!-- Warning when secrets are kept in clear text. -->
        <div
          v-if="backupSecretMode === 'include'"
          class="warn-msg"
          data-testid="settings-backup-plaintext-warning"
        >
          This backup will contain widget API keys, tokens, and private calendar URLs in clear text.
          Anyone who obtains the file can read them. Store it somewhere safe, or choose "Remove
          credentials" or "Encrypt with a passphrase" instead.
        </div>

        <div v-if="backupError" class="error-msg" data-testid="settings-backup-error">
          {{ backupError }}
        </div>

        <hr class="backup-divider" />

        <!-- Restore (Req 14.4, 14.5, 14.6, 14.8) -->
        <h3 class="subsection-title">Restore from backup</h3>
        <p class="section-help">
          Uploads a backup archive and replaces all current data. You are asked to confirm before
          the restore starts, and are signed out when it completes.
        </p>

        <div v-if="restoreError" class="error-msg" data-testid="settings-restore-error">
          {{ restoreError }}
        </div>

        <form @submit.prevent="handleRestore">
          <div class="form-group">
            <label for="settings-restore-file-input">Backup archive</label>
            <input
              id="settings-restore-file-input"
              type="file"
              accept=".zip,application/zip"
              data-testid="settings-restore-file"
              @change="onRestoreFileChange"
            />
          </div>

          <div class="form-group">
            <label for="settings-restore-passphrase">Passphrase (encrypted backups only)</label>
            <input
              id="settings-restore-passphrase"
              v-model="restorePassphrase"
              type="password"
              autocomplete="off"
              placeholder="Leave blank unless the backup is encrypted"
              data-testid="settings-restore-passphrase"
            />
          </div>

          <div class="backup-row backup-row--restore">
            <div class="backup-row__text">
              <label class="checkbox-label">
                <input
                  v-model="requireAllAssets"
                  type="checkbox"
                  data-testid="settings-restore-lenient"
                />
                <span>Require all widget images</span>
              </label>
              <p class="section-help checkbox-help">
                Uncheck to restore anyway when some widget images are missing (best-effort).
              </p>
            </div>
            <button
              type="submit"
              class="btn btn-danger"
              :disabled="restoreSubmitting || !restoreFile"
              data-testid="settings-restore-submit"
            >
              {{ restoreSubmitting ? 'Starting restore...' : 'Restore from backup' }}
            </button>
          </div>
        </form>
      </div>
    </section>
  </div>
</template>

<style scoped>
.section {
  margin-bottom: 2rem;
}

.section-title {
  font-size: 1.1rem;
  margin-bottom: 0.25rem;
}

.section-help {
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  margin-bottom: var(--space-3);
}

.localization-group {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-4);
  margin-bottom: var(--space-4);
}

.localization-help {
  margin-top: var(--space-2);
  margin-bottom: 0;
}

.actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.success-msg {
  color: var(--color-success);
  font-size: var(--font-sm);
}

.subsection-title {
  font-size: 1rem;
  margin-bottom: 0.25rem;
}

.warn-msg {
  border: 1px solid var(--color-warning);
  border-left-width: 4px;
  border-radius: var(--radius-md);
  padding: var(--space-3);
  margin-bottom: var(--space-3);
  color: var(--color-warning);
  font-size: var(--font-sm);
}

.backup-group {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: var(--space-4);
  margin-bottom: var(--space-4);
}

.backup-group:last-child {
  margin-bottom: 0;
}

.backup-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-4);
  flex-wrap: wrap;
}

.backup-row__text {
  flex: 1 1 20rem;
  min-width: 0;
}

.backup-row__help {
  margin-bottom: 0;
}

/* The restore row's button aligns with the checkbox at the top of the text
   block (the help line sits below the checkbox). */
.backup-row--restore {
  align-items: flex-start;
}

.backup-divider {
  border: none;
  border-top: 1px solid var(--color-border);
  margin: var(--space-4) 0;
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

.checkbox-help {
  margin-top: var(--space-1);
  margin-bottom: 0;
}
</style>
