<script setup lang="ts">
import { computed } from 'vue';

export interface TypographyConfig {
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: 'normal' | 'bold';
  textAlign?: 'left' | 'center' | 'right';
  textColor?: string;
}

const FONT_FAMILIES = [
  'System Default',
  'Inter',
  'Roboto Slab',
  'Bitter',
  'IBM Plex Sans',
  'IBM Plex Mono',
  'Literata',
  'Archivo',
  'Space Grotesk',
  'Public Sans',
] as const;

const DEFAULTS: Required<TypographyConfig> = {
  fontFamily: 'System Default',
  fontSize: 16,
  fontWeight: 'normal',
  textAlign: 'left',
  textColor: '#000000',
};

const props = defineProps<{
  modelValue: TypographyConfig;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: TypographyConfig];
}>();

function update(partial: Partial<TypographyConfig>) {
  emit('update:modelValue', { ...props.modelValue, ...partial });
}

const fontFamily = computed({
  get: () => props.modelValue.fontFamily ?? DEFAULTS.fontFamily,
  set: (v: string) => update({ fontFamily: v }),
});

const fontSize = computed({
  get: () => props.modelValue.fontSize ?? DEFAULTS.fontSize,
  set: (v: number) => update({ fontSize: v }),
});

const fontWeight = computed({
  get: () => props.modelValue.fontWeight ?? DEFAULTS.fontWeight,
  set: (v: 'normal' | 'bold') => update({ fontWeight: v }),
});

const textAlign = computed({
  get: () => props.modelValue.textAlign ?? DEFAULTS.textAlign,
  set: (v: 'left' | 'center' | 'right') => update({ textAlign: v }),
});

const textColor = computed({
  get: () => props.modelValue.textColor ?? DEFAULTS.textColor,
  set: (v: string) => update({ textColor: v }),
});

function resolveFontCss(family: string): string {
  if (family === 'System Default') {
    return "system-ui, -apple-system, sans-serif";
  }
  return `'${family}', sans-serif`;
}
</script>

<template>
  <fieldset class="typography-controls">
    <legend>Typography</legend>

    <div class="form-group">
      <label for="typo-font-family">Font Family</label>
      <select
        id="typo-font-family"
        v-model="fontFamily"
        data-testid="typo-font-family"
        :style="{ fontFamily: resolveFontCss(fontFamily) }"
      >
        <option v-for="f in FONT_FAMILIES" :key="f" :value="f" :style="{ fontFamily: resolveFontCss(f) }">{{ f }}</option>
      </select>
    </div>

    <div class="form-group">
      <label for="typo-font-size">Font Size (px)</label>
      <input
        id="typo-font-size"
        v-model.number="fontSize"
        type="number"
        min="12"
        max="120"
        data-testid="typo-font-size"
      />
    </div>

    <div class="form-group">
      <label for="typo-font-weight">Font Weight</label>
      <select id="typo-font-weight" v-model="fontWeight" data-testid="typo-font-weight">
        <option value="normal">Normal</option>
        <option value="bold">Bold</option>
      </select>
    </div>

    <div class="form-group">
      <label for="typo-text-align">Text Alignment</label>
      <select id="typo-text-align" v-model="textAlign" data-testid="typo-text-align">
        <option value="left">Left</option>
        <option value="center">Center</option>
        <option value="right">Right</option>
      </select>
    </div>

    <div class="form-group">
      <label for="typo-text-color">Text Color</label>
      <div class="color-input-wrapper">
        <input
          id="typo-text-color"
          v-model="textColor"
          type="color"
          data-testid="typo-text-color"
        />
        <input
          v-model="textColor"
          type="text"
          class="color-hex-input"
          pattern="^#[0-9a-fA-F]{6}$"
          placeholder="#000000"
          data-testid="typo-text-color-hex"
        />
      </div>
    </div>
  </fieldset>
</template>

<style scoped>
.typography-controls {
  border: 1px solid #ddd;
  border-radius: 4px;
  padding: 1rem;
  margin-top: 1rem;
}

.typography-controls legend {
  font-weight: 600;
  padding: 0 0.5rem;
}

.color-input-wrapper {
  display: flex;
  gap: 0.5rem;
  align-items: center;
}

.color-input-wrapper input[type='color'] {
  width: 40px;
  height: 34px;
  padding: 2px;
  border: 1px solid #ccc;
  border-radius: 4px;
  cursor: pointer;
}

.color-hex-input {
  flex: 1;
  padding: 0.5rem;
  border: 1px solid #ccc;
  border-radius: 4px;
  font-size: 1rem;
  font-family: monospace;
}
</style>
