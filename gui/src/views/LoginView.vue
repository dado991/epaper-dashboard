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
  <div class="container">
    <h1>Login</h1>

    <form @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
        <label for="login-username">Username</label>
        <input
          id="login-username"
          v-model="username"
          type="text"
          autocomplete="username"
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
          data-testid="login-password"
        />
      </div>

      <button type="submit" class="btn" :disabled="submitting" data-testid="login-submit">
        {{ submitting ? 'Logging in...' : 'Log In' }}
      </button>
    </form>
  </div>
</template>
