<script setup lang="ts">
import { computed, ref, watch } from 'vue';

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

// Generic CSS fallback category per family, so the preview degrades to a
// visually similar system font instead of always falling back to sans-serif.
const FONT_FALLBACKS: Record<string, string> = {
  'Roboto Slab': 'serif',
  Bitter: 'serif',
  Literata: 'serif',
  'IBM Plex Mono': 'monospace',
};

const DEFAULTS: Required<TypographyConfig> = {
  fontFamily: 'System Default',
  fontSize: 16,
  fontWeight: 'normal',
  textAlign: 'left',
  textColor: '#000000',
};

const FONT_SIZE_MIN = 12;
const FONT_SIZE_MAX = 120;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function clampFontSize(v: number): number {
  if (!Number.isFinite(v)) {
    return DEFAULTS.fontSize;
  }
  return Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, Math.round(v)));
}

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
  set: (v: number) => update({ fontSize: clampFontSize(v) }),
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

// Draft value for the free-text hex input, so we only emit fully-valid
// 6-digit hex colors (the native color picker requires them).
const hexDraft = ref(textColor.value);

watch(textColor, (v) => {
  if (v !== hexDraft.value) {
    hexDraft.value = v;
  }
});

function onHexInput(value: string) {
  hexDraft.value = value;
  if (HEX_COLOR_RE.test(value)) {
    textColor.value = value;
  }
}

function resolveFontCss(family: string): string {
  if (family === 'System Default') {
    return 'system-ui, -apple-system, sans-serif';
  }
  const fallback = FONT_FALLBACKS[family] ?? 'sans-serif';
  return `'${family}', ${fallback}`;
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
          :value="hexDraft"
          type="text"
          class="color-hex-input"
          :class="{ invalid: !HEX_COLOR_RE.test(hexDraft) }"
          pattern="^#[0-9a-fA-F]{6}$"
          placeholder="#000000"
          data-testid="typo-text-color-hex"
          @input="onHexInput(($event.target as HTMLInputElement).value)"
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

.color-hex-input.invalid {
  border-color: #d33;
  outline-color: #d33;
}
</style>
