import { ref, readonly } from 'vue';

export interface ConfirmDialogOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'danger' | 'default' | 'warning';
  /**
   * When true the dialog renders a single acknowledge button (no Cancel) for
   * informational warnings. `confirm()` still resolves true when acknowledged.
   */
  acknowledgeOnly?: boolean;
}

const visible = ref(false);
const options = ref<ConfirmDialogOptions>({ message: '' });
let resolvePromise: ((value: boolean) => void) | null = null;

export function useConfirmDialog() {
  function confirm(opts: ConfirmDialogOptions): Promise<boolean> {
    options.value = opts;
    visible.value = true;
    return new Promise<boolean>((resolve) => {
      resolvePromise = resolve;
    });
  }

  function handleConfirm() {
    visible.value = false;
    resolvePromise?.(true);
    resolvePromise = null;
  }

  function handleCancel() {
    visible.value = false;
    resolvePromise?.(false);
    resolvePromise = null;
  }

  return {
    visible: readonly(visible),
    options: readonly(options),
    confirm,
    handleConfirm,
    handleCancel,
  };
}
