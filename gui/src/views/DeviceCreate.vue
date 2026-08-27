<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { createDevice, resolveImageBaseUrl, ApiError } from '../api';

const router = useRouter();

const name = ref('');
const resolutionWidth = ref(800);
const resolutionHeight = ref(480);
const orientation = ref('landscape');
const colorMode = ref('monochrome');
const error = ref('');
const submitting = ref(false);
const apiKey = ref('');
const copied = ref(false);
const imageUrl = ref('');
const urlCopied = ref(false);

async function handleSubmit() {
  error.value = '';

  if (!name.value.trim()) {
    error.value = 'Device name is required';
    return;
  }

  submitting.value = true;
  try {
    const result = await createDevice({
      name: name.value.trim(),
      resolutionWidth: resolutionWidth.value,
      resolutionHeight: resolutionHeight.value,
      orientation: orientation.value,
      colorMode: colorMode.value,
    });
    apiKey.value = result.apiKey;

    // Build the pre-compiled image URL for the device
    try {
      const imageBaseUrl = await resolveImageBaseUrl();
      imageUrl.value = `${imageBaseUrl}/image?api_key=${encodeURIComponent(result.apiKey)}`;
    } catch {
      // Fallback: construct with relative hint
      imageUrl.value = `/image?api_key=${encodeURIComponent(result.apiKey)}`;
    }
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to create device (${err.status})`;
    } else {
      error.value = 'An unexpected error occurred';
    }
  } finally {
    submitting.value = false;
  }
}

function fallbackCopy(text: string): boolean {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let success = false;
  try {
    success = document.execCommand('copy');
  } catch {
    success = false;
  }
  document.body.removeChild(textarea);
  return success;
}

async function copyKey() {
  let success = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(apiKey.value);
      success = true;
    } catch {
      success = fallbackCopy(apiKey.value);
    }
  } else {
    success = fallbackCopy(apiKey.value);
  }

  if (success) {
    copied.value = true;
    setTimeout(() => (copied.value = false), 2000);
  }
}

async function copyUrl() {
  let success = false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(imageUrl.value);
      success = true;
    } catch {
      success = fallbackCopy(imageUrl.value);
    }
  } else {
    success = fallbackCopy(imageUrl.value);
  }

  if (success) {
    urlCopied.value = true;
    setTimeout(() => (urlCopied.value = false), 2000);
  }
}
</script>

<template>
  <div class="container">
    <h1>Create Device</h1>

    <!-- API Key display (shown only after successful creation) -->
    <div v-if="apiKey" class="api-key-box" data-testid="api-key-display">
      <h2 style="color: #c0392b; margin-bottom: 0.5rem">API Key Generated</h2>
      <p style="margin-bottom: 0.75rem; font-size: 0.9rem">
        Copy this key now. It will <strong>not be shown again</strong>.
      </p>
      <div class="key-row">
        <code data-testid="api-key-value">{{ apiKey }}</code>
        <button class="btn" @click="copyKey" data-testid="copy-key-btn">
          {{ copied ? 'Copied!' : 'Copy' }}
        </button>
      </div>

      <!-- Pre-compiled image URL -->
      <div v-if="imageUrl" style="margin-top: 1.25rem" data-testid="image-url-display">
        <h3 style="margin-bottom: 0.5rem">Device Image URL</h3>
        <p style="margin-bottom: 0.5rem; font-size: 0.9rem">
          Use this URL on the device to fetch its rendered dashboard image:
        </p>
        <div class="key-row">
          <code data-testid="image-url-value" style="word-break: break-all">{{ imageUrl }}</code>
          <button class="btn" @click="copyUrl" data-testid="copy-url-btn">
            {{ urlCopied ? 'Copied!' : 'Copy' }}
          </button>
        </div>
      </div>

      <button
        class="btn"
        style="margin-top: 1rem"
        @click="router.push('/')"
        data-testid="go-to-devices-btn"
      >
        Go to Device List
      </button>
    </div>

    <!-- Creation form -->
    <form v-else @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
        <label for="device-name">Name</label>
        <input id="device-name" v-model="name" type="text" data-testid="device-name" />
      </div>

      <div class="form-group">
        <label for="device-width">Resolution Width</label>
        <input
          id="device-width"
          v-model.number="resolutionWidth"
          type="number"
          min="1"
          data-testid="device-width"
        />
      </div>

      <div class="form-group">
        <label for="device-height">Resolution Height</label>
        <input
          id="device-height"
          v-model.number="resolutionHeight"
          type="number"
          min="1"
          data-testid="device-height"
        />
      </div>

      <div class="form-group">
        <label for="device-orientation">Orientation</label>
        <select id="device-orientation" v-model="orientation" data-testid="device-orientation">
          <option value="landscape">Landscape</option>
          <option value="portrait">Portrait</option>
        </select>
      </div>

      <div class="form-group">
        <label for="device-color-mode">Color Mode</label>
        <select id="device-color-mode" v-model="colorMode" data-testid="device-color-mode">
          <option value="monochrome">Monochrome</option>
          <option value="color">Color</option>
        </select>
      </div>

      <div class="actions">
        <button type="submit" class="btn" :disabled="submitting" data-testid="device-submit">
          {{ submitting ? 'Creating...' : 'Create Device' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="router.push('/')">Cancel</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
.api-key-box {
  background: #fff3cd;
  border: 2px solid #ffc107;
  border-radius: 8px;
  padding: 1.5rem;
  margin-bottom: 1.5rem;
}

.key-row {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  background: #fff;
  border: 1px solid #ddd;
  border-radius: 4px;
  padding: 0.5rem;
}

.key-row code {
  flex: 1;
  font-size: 0.85rem;
  word-break: break-all;
}
</style>
