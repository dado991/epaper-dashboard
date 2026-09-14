<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { postSetup, ApiError } from '../api';

const router = useRouter();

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
        <p class="setup-subtitle">Configure your admin account to get started.</p>
      </div>

      <form @submit.prevent="handleSubmit">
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
          <label for="timezone">Timezone</label>
          <select id="timezone" v-model="timezone" data-testid="setup-timezone">
            <option v-for="tz in timezoneOptions" :key="tz.value" :value="tz.value">
              {{ tz.label }}
            </option>
          </select>
        </div>

        <div class="form-group">
          <label>Unit System</label>
          <div class="unit-options">
            <label class="unit-option">
              <input
                type="radio"
                v-model="unitSystem"
                value="metric"
                data-testid="setup-unit-metric"
              />
              Metric
            </label>
            <label class="unit-option">
              <input
                type="radio"
                v-model="unitSystem"
                value="imperial"
                data-testid="setup-unit-imperial"
              />
              Imperial
            </label>
          </div>
        </div>

        <div class="form-group">
          <label for="language">Widget Language</label>
          <select id="language" v-model="language" data-testid="setup-language">
            <option value="en">English</option>
            <option value="it">Italiano</option>
          </select>
        </div>

        <div class="form-group">
          <label for="locale">Widget Locale</label>
          <select id="locale" v-model="locale" data-testid="setup-locale">
            <option value="en">English (en)</option>
            <option value="it">Italiano (it)</option>
          </select>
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
  padding: 1rem;
  background: #fafafa;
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
  background: #fff;
  border: 1px solid #e0e0e0;
  border-radius: 8px;
  padding: 2rem;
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
  font-size: 1.25rem;
  font-weight: 600;
  color: #1a1a1a;
  margin: 0;
}

.setup-subtitle {
  margin-top: 0.5rem;
  font-size: 0.875rem;
  color: #666;
}

.unit-options {
  display: flex;
  gap: 1rem;
  margin-top: 0.25rem;
}

.unit-option {
  font-weight: normal;
}

.field-hint {
  margin-top: 0.4rem;
  font-size: 0.75rem;
  line-height: 1.35;
  color: #888;
}

.setup-btn {
  width: 100%;
  margin-top: 0.5rem;
  padding: 0.6rem 1rem;
}
</style>
