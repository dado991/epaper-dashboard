<script setup lang="ts">
import { ref } from 'vue';
import TypographyControls from '../TypographyControls.vue';
import type { TypographyConfig } from '../TypographyControls.vue';

const props = defineProps<{
  initialConfig: Record<string, unknown>;
  widgetId: number;
}>();

const text = ref((props.initialConfig.text as string) || '');

const typography = ref<TypographyConfig>({
  fontFamily: (props.initialConfig.fontFamily as string) || 'System Default',
  fontSize: (props.initialConfig.fontSize as number) || 16,
  fontWeight: (props.initialConfig.fontWeight as 'normal' | 'bold') || 'normal',
  textAlign: (props.initialConfig.textAlign as 'left' | 'center' | 'right') || 'left',
  textColor: (props.initialConfig.textColor as string) || '#000000',
});

function buildConfig(): Record<string, unknown> {
  return {
    text: text.value,
    ...typography.value,
  };
}

defineExpose({ buildConfig });
</script>

<template>
  <div class="static-text-form">
    <div class="form-group">
      <label for="cfg-text">Text Content</label>
      <textarea id="cfg-text" v-model="text" rows="3" data-testid="widget-cfg-text"></textarea>
    </div>

    <TypographyControls v-model="typography" />
  </div>
</template>

<style scoped>
textarea {
  width: 100%;
  padding: var(--space-2);
  color: var(--color-text);
  background: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--font-md);
  font-family: inherit;
}
</style>
