<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import { useConfirmDialog } from '../composables/useConfirmDialog';

const { visible, options, handleConfirm, handleCancel } = useConfirmDialog();

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && visible.value) {
    handleCancel();
  }
}

onMounted(() => document.addEventListener('keydown', onKeydown));
onUnmounted(() => document.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <Transition name="confirm-fade">
      <div
        v-if="visible"
        class="confirm-overlay"
        @click.self="handleCancel"
        data-testid="confirm-dialog"
      >
        <div
          class="confirm-card"
          role="alertdialog"
          aria-modal="true"
          :aria-label="options.title || 'Confirm'"
        >
          <h3 v-if="options.title" class="confirm-title">{{ options.title }}</h3>
          <p class="confirm-message">{{ options.message }}</p>
          <div class="confirm-actions">
            <button
              class="btn btn-secondary"
              @click="handleCancel"
              data-testid="confirm-cancel-btn"
            >
              {{ options.cancelLabel || 'Cancel' }}
            </button>
            <button
              :class="['btn', options.variant === 'danger' ? 'btn-danger' : '']"
              @click="handleConfirm"
              data-testid="confirm-ok-btn"
            >
              {{ options.confirmLabel || 'Confirm' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  padding: var(--space-4);
}

.confirm-card {
  background: var(--color-surface);
  color: var(--color-text);
  border-radius: var(--radius-lg);
  padding: var(--space-5);
  width: 400px;
  max-width: 90vw;
  min-width: 280px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.18);
}

.confirm-title {
  font-size: var(--font-lg);
  margin-bottom: var(--space-2);
}

.confirm-message {
  font-size: var(--font-md);
  color: var(--color-text-muted);
  margin-bottom: var(--space-5);
  line-height: 1.5;
}

.confirm-actions {
  display: flex;
  gap: var(--space-3);
  justify-content: flex-end;
}

.confirm-actions .btn {
  min-width: 80px;
  padding: var(--space-3) var(--space-4);
  font-size: var(--font-md);
}

/* Transition */
.confirm-fade-enter-active,
.confirm-fade-leave-active {
  transition: opacity 0.15s ease;
}

.confirm-fade-enter-from,
.confirm-fade-leave-to {
  opacity: 0;
}
</style>
