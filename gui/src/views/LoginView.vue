<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { postLogin, ApiError } from '../api';

const router = useRouter();

const username = ref('');
const password = ref('');
const error = ref('');
const submitting = ref(false);

async function handleSubmit() {
  error.value = '';

  if (!username.value.trim() || !password.value) {
    error.value = 'Username and password are required';
    return;
  }

  submitting.value = true;
  try {
    await postLogin({
      username: username.value.trim(),
      password: password.value,
    });
    await router.replace('/');
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Login failed (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <div class="login-card">
      <div class="login-header">
        <img src="/favicon.svg" alt="ePaper Dashboard" class="login-logo" />
        <h1 class="login-title">ePaper Dashboard</h1>
      </div>

      <form @submit.prevent="handleSubmit">
        <div v-if="error" class="error-msg">{{ error }}</div>

        <div class="form-group">
          <label for="login-username">Username</label>
          <input
            id="login-username"
            v-model="username"
            type="text"
            autocomplete="username"
            placeholder="Enter your username"
            data-testid="login-username"
          />
        </div>

        <div class="form-group">
          <label for="login-password">Password</label>
          <input
            id="login-password"
            v-model="password"
            type="password"
            autocomplete="current-password"
            placeholder="Enter your password"
            data-testid="login-password"
          />
        </div>

        <button
          type="submit"
          class="btn login-btn"
          :disabled="submitting"
          data-testid="login-submit"
        >
          {{ submitting ? 'Logging in...' : 'Log In' }}
        </button>
      </form>
    </div>
  </div>
</template>

<style scoped>
.login-page {
  display: flex;
  align-items: center;
  justify-content: center;
  /*
   * Own the scroll here: `body` has `overflow: hidden`, so this is the only
   * scrollable ancestor. `height` + `overflow-y: auto` lets the form scroll on
   * short viewports instead of overflowing off-screen. `100dvh` accounts for
   * mobile browser chrome, with a `100vh` fallback.
   */
  height: 100vh;
  height: 100dvh;
  padding: 1rem;
  background: #fafafa;
  overflow-y: auto;
}

/* On short viewports, top-align so a tall card stays fully reachable. */
@media (max-height: 640px) {
  .login-page {
    align-items: flex-start;
  }
}

.login-card {
  width: 100%;
  max-width: 380px;
  background: #fff;
  border: 1px solid #e0e0e0;
  border-radius: 8px;
  padding: 2rem;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
}

.login-header {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-bottom: 1.75rem;
}

.login-logo {
  width: 48px;
  height: 48px;
  margin-bottom: 0.75rem;
}

.login-title {
  font-size: 1.25rem;
  font-weight: 600;
  color: #1a1a1a;
  margin: 0;
}

.login-btn {
  width: 100%;
  margin-top: 0.5rem;
  padding: 0.6rem 1rem;
}
</style>
