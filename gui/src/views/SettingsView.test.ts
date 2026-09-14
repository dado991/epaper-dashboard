import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import SettingsView from './SettingsView.vue';
import { getSettings, updateSettings, getMe, ApiError } from '../api';
import type { SettingsView as SettingsViewData } from '../api';
import { useTheme } from '../composables/useTheme';

/**
 * Example tests for the Settings page theme control (Task 3.8/3.9).
 *
 * SettingsView renders an AppSegmented Theme control (Light/Dark). Selecting a
 * theme applies it live via useTheme().applyTheme (Req 2.2) and persists via
 * updateSettings({ theme }) on save (Req 2.3). Backend errors surface through
 * the existing saveError path (Req 9.2, design §9).
 *
 * On mount the view loads getSettings (Global Settings) and getMe (credentials
 * username), so both are mocked. useTheme is mocked so applyTheme can be
 * asserted without touching the real <html> singleton.
 *
 * Requirements: 2.1, 2.2, 2.3, 9.2.
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    updateCredentials: vi.fn(),
    getMe: vi.fn(),
  };
});

// Mock useTheme so applyTheme is a spy and does not mutate the shared <html>.
const applyThemeMock = vi.fn();
vi.mock('../composables/useTheme', () => ({
  useTheme: vi.fn(() => ({ applyTheme: applyThemeMock })),
}));

const getSettingsMock = vi.mocked(getSettings);
const updateSettingsMock = vi.mocked(updateSettings);
const getMeMock = vi.mocked(getMe);

function makeSettings(overrides: Partial<SettingsViewData> = {}): SettingsViewData {
  return {
    timezone: 'UTC',
    unitSystem: 'metric',
    language: 'en',
    locale: 'en',
    eventRetentionHours: 72,
    theme: 'light',
    ...overrides,
  };
}

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

/** Flush onMounted async loads (getSettings + getMe). */
async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

describe('SettingsView theme control', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingsMock.mockResolvedValue(makeSettings());
    getMeMock.mockResolvedValue({ username: 'admin' });
    updateSettingsMock.mockImplementation(async (patch) => makeSettings(patch));
    vi.mocked(useTheme).mockReturnValue({
      // Only applyTheme is consumed by SettingsView; keep the shape minimal.
      applyTheme: applyThemeMock,
    } as unknown as ReturnType<typeof useTheme>);
  });

  it('renders both light and dark theme options (Req 2.1)', async () => {
    const wrapper = mount(SettingsView);
    await settle();

    const control = get(wrapper, 'settings-theme');
    expect(control.exists()).toBe(true);

    // AppSegmented renders one role="radio" button per option.
    const options = control.findAll('[role="radio"]');
    expect(options).toHaveLength(2);
    const labels = options.map((o) => o.text());
    expect(labels.some((l) => /light/i.test(l))).toBe(true);
    expect(labels.some((l) => /dark/i.test(l))).toBe(true);
  });

  it('applies the selected theme live via applyTheme on change (Req 2.2)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ theme: 'light' }));
    const wrapper = mount(SettingsView);
    await settle();

    const darkOption = get(wrapper, 'settings-theme')
      .findAll('[role="radio"]')
      .find((o) => /dark/i.test(o.text()));
    expect(darkOption).toBeDefined();

    await darkOption!.trigger('click');

    expect(applyThemeMock).toHaveBeenCalledWith('dark');
  });

  it('persists the theme via updateSettings({ theme }) on save (Req 2.3)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ theme: 'light' }));
    const wrapper = mount(SettingsView);
    await settle();

    const darkOption = get(wrapper, 'settings-theme')
      .findAll('[role="radio"]')
      .find((o) => /dark/i.test(o.text()));
    await darkOption!.trigger('click');

    // Changing the theme makes the form dirty and enables Save. Submitting the
    // form triggers @submit.prevent="handleSaveSettings".
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(updateSettingsMock).toHaveBeenCalledTimes(1);
    const patch = updateSettingsMock.mock.calls[0]![0];
    expect(patch).toMatchObject({ theme: 'dark' });
  });

  it('surfaces a backend error through saveError when persisting fails (Req 9.2)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ theme: 'light' }));
    updateSettingsMock.mockRejectedValue(
      new ApiError(400, { error: "theme must be 'light' or 'dark'" }),
    );

    const wrapper = mount(SettingsView);
    await settle();

    const darkOption = get(wrapper, 'settings-theme')
      .findAll('[role="radio"]')
      .find((o) => /dark/i.test(o.text()));
    await darkOption!.trigger('click');

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const errorEl = get(wrapper, 'settings-save-error');
    expect(errorEl.exists()).toBe(true);
    expect(errorEl.text()).toContain("theme must be 'light' or 'dark'");
  });
});
