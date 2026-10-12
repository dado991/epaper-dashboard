<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { createWidget, ApiError } from '../api';
import { WIDGET_TYPES } from '../components/widgets/index';
import { AppSelect } from '../components/controls';

const router = useRouter();

const name = ref('');
const type = ref('static_text');
const error = ref('');
const submitting = ref(false);

// Type → AppSelect (styled native <select>, design §4). The value stays the
// widget-type string enum so the create payload is unchanged.
const typeOptions = WIDGET_TYPES.map((t) => ({ value: t.value, label: t.label }));

async function handleSubmit() {
  error.value = '';
  submitting.value = true;
  try {
    // No minimum-fetch-interval is sent on create: the backend defaults remote
    // widgets to 15 min and forces static/computed widgets to 0 (Req 3.4, 3.6).
    const widget = await createWidget({
      name: name.value.trim(),
      type: type.value,
      config: {},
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

      <div class="form-grid">
        <div class="form-group form-grid__full">
          <label for="widget-name">Name</label>
          <input id="widget-name" v-model="name" type="text" required data-testid="widget-name" />
        </div>

        <div class="form-group form-grid__full">
          <label id="widget-type-label">Type</label>
          <AppSelect v-model="type" :options="typeOptions" data-testid="widget-type" />
        </div>
      </div>

      <div class="actions form-actions">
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

<style scoped>
.form-actions {
  margin-top: var(--space-4);
}
</style>
