<script setup lang="ts">
/**
 * Post-restore credentials page (Req: restore UX).
 *
 * Shown when `GET /api/setup/status` reports `reason: 'credentials-required'`:
 * a backup has been restored, so the installation's settings (timezone, units,
 * language, widgets, dashboards, devices…) are already in place, but the backup
 * never carried the admin password. The operator only needs to (re)set a
 * username + password here — NOT re-run the full first-run wizard, which would
 * misleadingly re-ask for timezone/units that are already restored.
 *
 * Posts to the same `/api/setup` endpoint, which updates the credential-less
 * settings row in place (timezone/units omitted → restored values kept).
 */
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { getSetupStatus, postSetup, ApiError } from '../api';

const router = useRouter();

const username = ref('');
const password = ref('');
const passwordConfirm = ref('');
const error = ref('');
const submitting = ref(false);

onMounted(async () => {
  // Guard the route: if this installation isn't in the post-restore
  // credentials-required state, send the operator where they belong so this
  // page can't be reached out of context (fresh install → wizard; already
  // set up → login).
  try {
    const { reason } = await getSetupStatus();
    if (reason === 'uninitialized') {
      await router.replace('/setup');
    } else if (reason === 'complete') {
      await router.replace('/login');
    }
  } catch {
    // Status check failed — leave the form up; a submit will surface errors.
  }
});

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
    // No timezone/unitSystem: the restored settings row already carries them,
    // and the backend keeps them for the credentials-only path.
    await postSetup({
      username: username.value.trim(),
      password: password.value,
    });
    await router.replace('/login');
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Could not set credentials (${err.status})`;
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
        <h1 class="setup-title">Set administrator credentials</h1>
        <p class="setup-subtitle">
          Your backup has been restored. For security, administrator credentials are never stored
          in a backup — choose a username and password to sign in.
        </p>
      </div>

      <form data-testid="set-credentials-form" @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg" data-testid="set-credentials-error">{{ error }}</div>

        <div class="form-group">
          <label for="username">Username</label>
          <input
            id="username"
            v-model="username"
            type="text"
            autocomplete="username"
            placeholder="Choose a username"
            data-testid="set-credentials-username"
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
            data-testid="set-credentials-password"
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
            data-testid="set-credentials-password-confirm"
          />
        </div>

        <button
          type="submit"
          class="btn setup-btn"
          :disabled="submitting"
          data-testid="set-credentials-submit"
        >
          {{ submitting ? 'Saving...' : 'Save and continue' }}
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
  height: 100vh;
  height: 100dvh;
  padding: var(--space-4);
  background: var(--color-bg);
  overflow-y: auto;
}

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
  text-align: center;
}

.setup-subtitle {
  margin-top: var(--space-2);
  font-size: var(--font-sm);
  color: var(--color-text-muted);
  text-align: center;
}

.setup-btn {
  width: 100%;
  margin-top: 0.5rem;
  padding: 0.6rem 1rem;
}
</style>
