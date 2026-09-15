<script setup lang="ts">
import { ref, watch } from 'vue';
import { uploadWidgetImage, ApiError } from '../../api';
import { AppSegmented, AppSelect } from '../controls';
import type { SegmentedOption } from '../controls/AppSegmented.vue';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const emit = defineEmits<{
  'update:showRefreshInterval': [show: boolean];
}>();

const imageSourceMode = ref<'upload' | 'url'>(
  (props.initialConfig.imageSourceMode as 'upload' | 'url') || 'upload',
);
const sourceUrl = ref(
  (props.initialConfig.sourceUrl as string) || (props.initialConfig.imageUrl as string) || '',
);
const objectFit = ref((props.initialConfig.objectFit as string) || 'contain');
const objectPosition = ref((props.initialConfig.objectPosition as string) || 'center');
const imageFile = ref<File | null>(null);

// Upload state
const uploading = ref(false);
const uploadResult = ref<{ success: boolean; error?: string } | null>(null);

const urlTestResult = ref<{ reachable: boolean; detectedType?: string; error?: string } | null>(
  null,
);
const urlTesting = ref(false);

// Control options (design §4). All values stay their existing string enums so
// the emitted config is contract-valid.
const sourceModeOptions: SegmentedOption<'upload' | 'url'>[] = [
  { value: 'upload', label: 'Upload' },
  { value: 'url', label: 'URL' },
];

const objectFitOptions: SegmentedOption<string>[] = [
  { value: 'contain', label: 'Contain' },
  { value: 'cover', label: 'Cover' },
  { value: 'fill', label: 'Fill' },
  { value: 'none', label: 'None' },
];

const objectPositionOptions: { value: string; label: string }[] = [
  { value: 'center', label: 'Center' },
  { value: 'top', label: 'Top' },
  { value: 'bottom', label: 'Bottom' },
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
];

// Emit refresh interval visibility whenever source mode changes
watch(
  imageSourceMode,
  (mode) => {
    emit('update:showRefreshInterval', mode === 'url');
  },
  { immediate: true },
);

function onImageFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  imageFile.value = input.files?.[0] ?? null;
  uploadResult.value = null;
}

async function handleUpload() {
  if (!imageFile.value) return;
  uploading.value = true;
  uploadResult.value = null;
  try {
    await uploadWidgetImage(props.widgetId, imageFile.value);
    uploadResult.value = { success: true };
  } catch (err) {
    if (err instanceof ApiError) {
      const body = err.body as { error?: string };
      uploadResult.value = {
        success: false,
        error: body?.error ?? `Upload failed (${err.status})`,
      };
    } else {
      uploadResult.value = { success: false, error: 'Upload failed' };
    }
  } finally {
    uploading.value = false;
  }
}

async function testImageUrl() {
  if (!sourceUrl.value) return;
  urlTesting.value = true;
  urlTestResult.value = null;
  try {
    const res = await fetch(`/api/widgets/test-url?url=${encodeURIComponent(sourceUrl.value)}`, {
      credentials: 'include',
    });
    urlTestResult.value = await res.json();
  } catch {
    urlTestResult.value = { reachable: false, error: 'Network error' };
  } finally {
    urlTesting.value = false;
  }
}

function buildConfig(): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    imageSourceMode: imageSourceMode.value,
    objectFit: objectFit.value,
    objectPosition: objectPosition.value,
  };
  if (imageSourceMode.value === 'url') {
    cfg.sourceUrl = sourceUrl.value;
  }
  return cfg;
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="static-image-form">
    <div class="form-group">
      <label id="cfg-image-source-mode-label">Image Source</label>
      <AppSegmented
        v-model="imageSourceMode"
        :options="sourceModeOptions"
        aria-label="Image Source"
        data-testid="widget-cfg-image-source-mode"
      />
    </div>

    <div v-if="imageSourceMode === 'upload'" class="form-group">
      <label for="cfg-image-file">Image File</label>
      <div class="upload-row">
        <input
          id="cfg-image-file"
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          data-testid="widget-cfg-image-file"
          @change="onImageFileChange"
        />
        <button
          type="button"
          class="btn"
          :disabled="!imageFile || uploading"
          data-testid="widget-upload-image-btn"
          @click="handleUpload"
        >
          {{ uploading ? 'Uploading...' : 'Upload' }}
        </button>
      </div>
      <div v-if="uploadResult" class="upload-result">
        <span v-if="uploadResult.success" class="test-success"
          >&#x2713; Image uploaded successfully</span
        >
        <span v-else class="test-error">&#x2717; {{ uploadResult.error }}</span>
      </div>
    </div>

    <div v-if="imageSourceMode === 'url'" class="form-group">
      <label for="cfg-image-url">Image URL</label>
      <input
        id="cfg-image-url"
        v-model="sourceUrl"
        type="text"
        data-testid="widget-cfg-image-url"
      />
    </div>

    <div v-if="imageSourceMode === 'url'" class="form-group">
      <button
        type="button"
        class="btn btn-secondary"
        :disabled="urlTesting || !sourceUrl"
        data-testid="widget-test-url-btn"
        @click="testImageUrl"
      >
        {{ urlTesting ? 'Testing...' : 'Test URL' }}
      </button>
      <div v-if="urlTestResult" class="url-test-result">
        <span v-if="urlTestResult.reachable" class="test-success">
          &#x2713; Reachable &mdash; {{ urlTestResult.detectedType }}
        </span>
        <span v-else class="test-error">
          &#x2717; {{ urlTestResult.error || 'Not reachable' }}
        </span>
      </div>
    </div>

    <!--
      Object fit + position are two short setting controls; pair them
      two-per-row on widescreen (design §7), stacking below 768px. Values keep
      their existing string-enum contract.
    -->
    <div class="form-grid">
      <div class="form-group">
        <label id="cfg-object-fit-label">Object Fit</label>
        <AppSegmented
          v-model="objectFit"
          :options="objectFitOptions"
          aria-label="Object Fit"
          data-testid="widget-cfg-object-fit"
        />
      </div>

      <div class="form-group">
        <label id="cfg-object-position-label">Object Position</label>
        <AppSelect
          v-model="objectPosition"
          :options="objectPositionOptions"
          data-testid="widget-cfg-object-position"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.upload-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

input[type='text'] {
  width: 100%;
  min-height: var(--touch-min);
  padding: var(--space-2);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
}

.upload-result {
  margin-top: var(--space-2);
  font-size: var(--font-sm);
}

.url-test-result {
  margin-top: var(--space-2);
  font-size: var(--font-sm);
}

.test-success {
  color: var(--color-success);
}

.test-error {
  color: var(--color-danger);
}
</style>
