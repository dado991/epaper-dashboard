<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import {
  getSettings,
  updateSettings,
  updateCredentials,
  getMe,
  ApiError,
  type SettingsView,
} from '../api';
import { AppSegmented, AppCombobox } from '../components/controls';
import type { SegmentedOption } from '../components/controls/AppSegmented.vue';
import { IconSun, IconMoon } from '../components/icons';
import { useTheme } from '../composables/useTheme';

const { applyTheme } = useTheme();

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
</style>
