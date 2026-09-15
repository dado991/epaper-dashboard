import { ref } from 'vue';
import { getSettings } from '../api';

export type Theme = 'light' | 'dark';

// Module-level singleton state: shared across all callers of useTheme().
const current = ref<Theme>('light');

/**
 * Apply a theme by toggling the `data-theme` attribute on <html>.
 * Light is the `:root` default (attribute removed); dark sets
 * `data-theme='dark'` so the semantic-token overrides take effect.
 */
function applyTheme(theme: Theme): void {
  current.value = theme;
  if (theme === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
  } else {
    document.documentElement.removeAttribute('data-theme'); // light = :root default
  }
}

/**
 * First-load default only: consult `prefers-color-scheme` when no persisted
 * preference exists yet; ultimate fallback is 'light' if matchMedia is
 * unavailable. This is never used once a theme is persisted (Req 2.5).
 */
function firstLoadDefault(): Theme {
  try {
    if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      return 'dark';
    }
  } catch {
    // matchMedia unavailable — fall through to 'light'
  }
  return 'light';
}

export function useTheme() {
  async function initFromSettings(): Promise<void> {
    try {
      const s = await getSettings();
      // Persisted settings theme is authoritative once set.
      applyTheme(s.theme ?? firstLoadDefault());
    } catch {
      // Settings absent/unset or load failure: seed the first-load default from
      // prefers-color-scheme, ultimately falling back to 'light' (Req 2.5, §9).
      applyTheme(firstLoadDefault());
    }
  }

  return { theme: current, applyTheme, initFromSettings };
}
