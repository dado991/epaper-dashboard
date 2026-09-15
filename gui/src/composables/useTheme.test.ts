import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsView } from '../api';
import { useTheme } from './useTheme';

// Mock the api module so we can control getSettings' resolved/rejected value.
vi.mock('../api', () => ({ getSettings: vi.fn() }));

// Import the mocked function after the mock is registered so we can drive it.
import { getSettings } from '../api';

const mockedGetSettings = vi.mocked(getSettings);

function makeSettings(overrides: Partial<SettingsView> = {}): SettingsView {
  return {
    timezone: 'UTC',
    unitSystem: 'metric',
    language: 'en',
    locale: 'en',
    eventRetentionHours: 24,
    theme: 'light',
    ...overrides,
  };
}

/**
 * Install a matchMedia stub that reports whether the OS prefers dark.
 * Pass `undefined` to simulate matchMedia being entirely unavailable.
 */
function stubMatchMedia(prefersDark: boolean | undefined): void {
  if (prefersDark === undefined) {
    // Remove matchMedia entirely to exercise the fallback path.
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    return;
  }
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query.includes('dark') ? prefersDark : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe('useTheme', () => {
  beforeEach(() => {
    mockedGetSettings.mockReset();
    // The composable is a module-level singleton and mutates the shared <html>
    // element, so reset the data-theme attribute between tests for isolation.
    document.documentElement.removeAttribute('data-theme');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute('data-theme');
  });

  describe('applyTheme', () => {
    it("sets html[data-theme='dark'] when applying dark", () => {
      const { theme, applyTheme } = useTheme();

      applyTheme('dark');

      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(theme.value).toBe('dark');
    });

    it('removes the data-theme attribute when applying light', () => {
      const { theme, applyTheme } = useTheme();

      // Start from dark so we can observe the attribute being removed.
      applyTheme('dark');
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

      applyTheme('light');

      expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
      expect(theme.value).toBe('light');
    });
  });

  describe('initFromSettings', () => {
    it('applies the persisted dark theme, and it wins over a light OS preference', async () => {
      mockedGetSettings.mockResolvedValueOnce(makeSettings({ theme: 'dark' }));
      // matchMedia reports light — the persisted value must still win.
      stubMatchMedia(false);

      const { theme, initFromSettings } = useTheme();
      await initFromSettings();

      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(theme.value).toBe('dark');
    });

    it('applies the persisted light theme, and it wins over a dark OS preference', async () => {
      mockedGetSettings.mockResolvedValueOnce(makeSettings({ theme: 'light' }));
      // matchMedia reports dark — the persisted value must still win.
      stubMatchMedia(true);

      const { theme, initFromSettings } = useTheme();
      // Seed a stale value so we can confirm the persisted light theme is applied.
      useTheme().applyTheme('dark');
      await initFromSettings();

      expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
      expect(theme.value).toBe('light');
    });

    it('seeds the first-load default from prefers-color-scheme: dark when settings load fails', async () => {
      mockedGetSettings.mockRejectedValueOnce(new Error('network down'));
      stubMatchMedia(true);

      const { theme, initFromSettings } = useTheme();
      await initFromSettings();

      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(theme.value).toBe('dark');
    });

    it('seeds light when settings load fails and prefers-color-scheme is light', async () => {
      mockedGetSettings.mockRejectedValueOnce(new Error('network down'));
      stubMatchMedia(false);

      const { theme, initFromSettings } = useTheme();
      await initFromSettings();

      expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
      expect(theme.value).toBe('light');
    });

    it('falls back to light when settings load fails and matchMedia is unavailable', async () => {
      mockedGetSettings.mockRejectedValueOnce(new Error('network down'));
      stubMatchMedia(undefined);

      const { theme, initFromSettings } = useTheme();
      await initFromSettings();

      expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
      expect(theme.value).toBe('light');
    });
  });
});
