<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { createWidget, ApiError } from '../api';
import { WIDGET_TYPES } from '../components/widgets/index';

const router = useRouter();

const name = ref('');
const type = ref('static_text');
const error = ref('');
const submitting = ref(false);

async function handleSubmit() {
  error.value = '';
  submitting.value = true;
  try {
    const widget = await createWidget({
      name: name.value.trim(),
      type: type.value,
      config: {},
      refreshIntervalMinutes: 180,
    });
    await router.push(`/widgets/${widget.id}/edit`);
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      error.value = body?.error ?? `Failed to create widget (${err.status})`;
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
    <h1>Create Widget</h1>

    <form @submit.prevent="handleSubmit">
      <div v-if="error" class="error-msg">{{ error }}</div>

      <div class="form-group">
        <label for="widget-name">Name</label>
        <input id="widget-name" v-model="name" type="text" required data-testid="widget-name" />
      </div>

      <div class="form-group">
        <label for="widget-type">Type</label>
        <select id="widget-type" v-model="type" data-testid="widget-type">
          <option v-for="t in WIDGET_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
        </select>
      </div>

      <div class="actions" style="margin-top: 1rem">
        <button type="submit" class="btn" :disabled="submitting" data-testid="widget-submit">
          {{ submitting ? 'Creating...' : 'Create Widget' }}
        </button>
        <button type="button" class="btn btn-secondary" @click="router.push('/widgets')">
          Cancel
        </button>
      </div>
    </form>
  </div>
</template>
