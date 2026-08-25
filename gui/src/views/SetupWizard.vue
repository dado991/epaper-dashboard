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
const error = ref('');
const submitting = ref(false);

// Generate timezone options
const timezones: string[] = (() => {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    // Fallback for older browsers
    return ['UTC', 'Europe/Rome', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'Asia/Tokyo'];
  }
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
  <div class="container">
    <h1>First-Run Setup</h1>
    <p style="margin-bottom: 1.5rem; color: #666">
      Configure your admin account to get started.
    </p>

    <form @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
        <label for="username">Username</label>
        <input
          id="username"
          v-model="username"
          type="text"
          autocomplete="username"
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
          data-testid="setup-password-confirm"
        />
      </div>

      <div class="form-group">
        <label for="timezone">Timezone</label>
        <select id="timezone" v-model="timezone" data-testid="setup-timezone">
          <option v-for="tz in timezones" :key="tz" :value="tz">{{ tz }}</option>
        </select>
      </div>

      <div class="form-group">
        <label>Unit System</label>
        <div style="display: flex; gap: 1rem; margin-top: 0.25rem">
          <label style="font-weight: normal">
            <input
              type="radio"
              v-model="unitSystem"
              value="metric"
              data-testid="setup-unit-metric"
            />
            Metric
          </label>
          <label style="font-weight: normal">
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

      <button type="submit" class="btn" :disabled="submitting" data-testid="setup-submit">
        {{ submitting ? 'Setting up...' : 'Complete Setup' }}
      </button>
    </form>
  </div>
</template>
