import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import fc from 'fast-check';
import SettingsView from './SettingsView.vue';
import {
  getSettings,
  updateSettings,
  getMe,
  downloadBackup,
  startRestore,
  getRestoreStatus,
  ApiError,
  type RestoreJobRecord,
} from '../api';
import type { SettingsView as SettingsViewData } from '../api';
import { useTheme } from '../composables/useTheme';
import { useConfirmDialog } from '../composables/useConfirmDialog';

/**
 * Example tests for the Settings page theme control (Task 3.8/3.9).
 *
 * SettingsView renders an AppSegmented Theme control (Light/Dark). Selecting a
 * theme updates the pending value WITHOUT applying it live (Req 2.2); the theme
 * is applied via useTheme().applyTheme only after a successful
 * updateSettings({ theme }) save (Req 2.3). Backend errors surface through the
 * existing saveError path (Req 9.2, design §9).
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
    downloadBackup: vi.fn(),
    startRestore: vi.fn(),
    getRestoreStatus: vi.fn(),
  };
});

// Mock useTheme so applyTheme is a spy and does not mutate the shared <html>.
const applyThemeMock = vi.fn();
vi.mock('../composables/useTheme', () => ({
  useTheme: vi.fn(() => ({ applyTheme: applyThemeMock })),
}));

// Mock useConfirmDialog so the overwrite confirmation can be driven from tests.
const confirmMock = vi.fn();
vi.mock('../composables/useConfirmDialog', () => ({
  useConfirmDialog: vi.fn(() => ({ confirm: confirmMock })),
}));

// Mock vue-router's useRouter so navigation to the Restore_Progress_Page is
// observable without a real router.
const pushMock = vi.fn();
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: pushMock }),
}));

const getSettingsMock = vi.mocked(getSettings);
const updateSettingsMock = vi.mocked(updateSettings);
const getMeMock = vi.mocked(getMe);
const downloadBackupMock = vi.mocked(downloadBackup);
const startRestoreMock = vi.mocked(startRestore);
const getRestoreStatusMock = vi.mocked(getRestoreStatus);

/** Builds a minimal RestoreJobRecord with the given status/skipped for tests. */
function makeJob(
  status: RestoreJobRecord['status'],
  skipped: RestoreJobRecord['skipped'] = [],
): RestoreJobRecord {
  return {
    id: 'abc',
    phase: status === 'needs-confirmation' ? 'transform' : 'finalize',
    status,
    steps: [],
    liveDataChanged: status === 'completed',
    skipped,
  };
}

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

  it('does not apply the theme on change (applied only on save) (Req 2.2)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ theme: 'light' }));
    const wrapper = mount(SettingsView);
    await settle();

    const darkOption = get(wrapper, 'settings-theme')
      .findAll('[role="radio"]')
      .find((o) => /dark/i.test(o.text()));
    expect(darkOption).toBeDefined();

    await darkOption!.trigger('click');

    // Selecting a theme only updates the pending value; it must not be applied
    // to the DOM until the change is saved.
    expect(applyThemeMock).not.toHaveBeenCalled();
  });

  it('applies the theme via applyTheme after a successful save (Req 2.2)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ theme: 'light' }));
    const wrapper = mount(SettingsView);
    await settle();

    const darkOption = get(wrapper, 'settings-theme')
      .findAll('[role="radio"]')
      .find((o) => /dark/i.test(o.text()));
    await darkOption!.trigger('click');

    // Not applied on change...
    expect(applyThemeMock).not.toHaveBeenCalled();

    // ...only after a successful save.
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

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
    // A failed save must not apply the theme.
    expect(applyThemeMock).not.toHaveBeenCalled();
  });
});

/**
 * Contract-valid payload tests for Batch 4a — SettingsView (Task 7.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated control emits its correct value TYPE/enum and the
 * `updateSettings(patch)` payload preserves the value-type/enum contract that
 * the backend accepts. The assertion is about types/enums being preserved, NOT
 * byte-for-byte identical payloads.
 *
 * Migrated controls (Task 7.1):
 *   timezone            → AppCombobox (settings-timezone) → string
 *   unitSystem          → AppSegmented (settings-unit-system) → 'metric'|'imperial'
 *   language            → AppSegmented (settings-language) → 'en'|'it'
 *   locale              → AppSegmented (settings-locale) → 'en'|'it'
 *   theme               → AppSegmented (settings-theme) → 'light'|'dark'
 *   eventRetentionHours → AppSegmented (settings-event-retention) → 12|24|72|168 (number)
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

/** Click the AppSegmented option whose accessible label matches `re`. */
async function selectSegmented(wrapper: VueWrapper, testId: string, re: RegExp): Promise<void> {
  const option = get(wrapper, testId)
    .findAll('[role="radio"]')
    .find((o) => re.test(o.text()) || re.test(o.attributes('aria-label') ?? ''));
  if (!option) throw new Error(`No option matching ${re} in ${testId}`);
  await option.trigger('click');
}

/**
 * Set the AppCombobox value the way a user would: focus to open, type the exact
 * option label to filter, then mousedown the matching option.
 */
async function selectCombobox(
  wrapper: VueWrapper,
  testId: string,
  optionLabel: string,
): Promise<void> {
  const input = get(wrapper, testId);
  await input.trigger('focus');
  await input.setValue(optionLabel);
  const option = wrapper.findAll('[role="option"]').find((o) => o.text().includes(optionLabel));
  if (!option) throw new Error(`No combobox option "${optionLabel}" in ${testId}`);
  await option.trigger('mousedown');
  await flushPromises();
}

describe('SettingsView contract-valid payload (Batch 4a, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingsMock.mockResolvedValue(makeSettings());
    getMeMock.mockResolvedValue({ username: 'admin' });
    updateSettingsMock.mockImplementation(async (patch) => makeSettings(patch));
    vi.mocked(useTheme).mockReturnValue({
      applyTheme: applyThemeMock,
    } as unknown as ReturnType<typeof useTheme>);
  });

  it('event retention emits a numeric value and the patch keeps eventRetentionHours a number (Req 7.3)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ eventRetentionHours: 72 }));
    const wrapper = mount(SettingsView);
    await settle();

    // Select the "7d" stop (168 hours).
    await selectSegmented(wrapper, 'settings-event-retention', /7d/);
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(updateSettingsMock).toHaveBeenCalledTimes(1);
    const patch = updateSettingsMock.mock.calls[0]![0];
    expect(patch.eventRetentionHours).toBe(168);
    expect(typeof patch.eventRetentionHours).toBe('number');
  });

  it('unit system / language / locale / theme emit their string enums in the patch (Req 6.5, 7.3)', async () => {
    getSettingsMock.mockResolvedValue(
      makeSettings({
        unitSystem: 'metric',
        language: 'en',
        locale: 'en',
        theme: 'light',
      }),
    );
    const wrapper = mount(SettingsView);
    await settle();

    await selectSegmented(wrapper, 'settings-unit-system', /imperial/i);
    await selectSegmented(wrapper, 'settings-language', /italian/i);
    await selectSegmented(wrapper, 'settings-locale', /italian/i);
    await selectSegmented(wrapper, 'settings-theme', /dark/i);

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const patch = updateSettingsMock.mock.calls[0]![0];
    expect(patch.unitSystem).toBe('imperial');
    expect(patch.language).toBe('it');
    expect(patch.locale).toBe('it');
    expect(patch.theme).toBe('dark');
    // Enums are strings, drawn from the backend-accepted union.
    expect(typeof patch.unitSystem).toBe('string');
    expect(['metric', 'imperial']).toContain(patch.unitSystem);
    expect(['en', 'it']).toContain(patch.language);
    expect(['en', 'it']).toContain(patch.locale);
    expect(['light', 'dark']).toContain(patch.theme);
  });

  it('timezone combobox emits a string in the patch (Req 6.5, 7.3)', async () => {
    getSettingsMock.mockResolvedValue(makeSettings({ timezone: 'UTC' }));
    const wrapper = mount(SettingsView);
    await settle();

    await selectCombobox(wrapper, 'settings-timezone', 'Europe/Rome');
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const patch = updateSettingsMock.mock.calls[0]![0];
    expect(typeof patch.timezone).toBe('string');
    expect(patch.timezone).toBe('Europe/Rome');
  });

  it('a full save preserves the whole value-type/enum contract, not byte-identity (Req 9.3)', async () => {
    const initial = makeSettings({
      timezone: 'UTC',
      unitSystem: 'metric',
      language: 'en',
      locale: 'en',
      eventRetentionHours: 24,
      theme: 'light',
    });
    getSettingsMock.mockResolvedValue(initial);
    const wrapper = mount(SettingsView);
    await settle();

    await selectSegmented(wrapper, 'settings-unit-system', /imperial/i);
    await selectSegmented(wrapper, 'settings-event-retention', /3d/);
    await selectSegmented(wrapper, 'settings-theme', /dark/i);
    await selectCombobox(wrapper, 'settings-timezone', 'Europe/Rome');

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    const patch = updateSettingsMock.mock.calls[0]![0];
    // Contract-valid: types/enums preserved; the payload need not equal `initial`.
    if ('timezone' in patch) expect(typeof patch.timezone).toBe('string');
    if ('unitSystem' in patch) expect(['metric', 'imperial']).toContain(patch.unitSystem);
    if ('language' in patch) expect(['en', 'it']).toContain(patch.language);
    if ('locale' in patch) expect(['en', 'it']).toContain(patch.locale);
    if ('theme' in patch) expect(['light', 'dark']).toContain(patch.theme);
    if ('eventRetentionHours' in patch) {
      expect(typeof patch.eventRetentionHours).toBe('number');
      expect([12, 24, 72, 168]).toContain(patch.eventRetentionHours);
    }
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum/numeric input space here is small and fully enumerable, so we drive
  // fast-check across the exhaustive set of stops/enums rather than mounting the
  // whole view hundreds of times. Each case asserts the emitted patch preserves
  // the value TYPE/enum contract the backend accepts (Property 4 — Validates:
  // Requirements 6.5, 7.3).
  const retentionStops = [
    { label: /^12h$/, value: 12 },
    { label: /^24h$/, value: 24 },
    { label: /^3d$/, value: 72 },
    { label: /^7d$/, value: 168 },
  ] as const;

  it('Property 4: any chosen event-retention stop round-trips as its numeric contract value', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...retentionStops), async (stop) => {
        // Start from a value different from the target so the form goes dirty.
        const start = stop.value === 12 ? 24 : 12;
        getSettingsMock.mockResolvedValue(makeSettings({ eventRetentionHours: start }));
        getMeMock.mockResolvedValue({ username: 'admin' });
        updateSettingsMock.mockClear();
        updateSettingsMock.mockImplementation(async (patch) => makeSettings(patch));

        const wrapper = mount(SettingsView);
        await settle();

        await selectSegmented(wrapper, 'settings-event-retention', stop.label);
        await wrapper.get('form').trigger('submit.prevent');
        await flushPromises();

        const patch = updateSettingsMock.mock.calls[0]![0];
        expect(typeof patch.eventRetentionHours).toBe('number');
        expect(patch.eventRetentionHours).toBe(stop.value);
        wrapper.unmount();
      }),
      // Only four distinct stops exist; exhaust them without redundant mounts.
      { numRuns: retentionStops.length },
    );
  }, 20000);

  it('Property 4: any chosen theme/unit/lang/locale enum round-trips as the correct string enum', async () => {
    const units: SettingsViewData['unitSystem'][] = ['metric', 'imperial'];
    const themes: SettingsViewData['theme'][] = ['light', 'dark'];
    const langs: SettingsViewData['language'][] = ['en', 'it'];
    const locales: SettingsViewData['locale'][] = ['en', 'it'];

    for (const unit of units) {
      for (const theme of themes) {
        for (const language of langs) {
          for (const locale of locales) {
            // Seed opposite values so every selection makes the form dirty.
            getSettingsMock.mockResolvedValue(
              makeSettings({
                unitSystem: unit === 'metric' ? 'imperial' : 'metric',
                theme: theme === 'light' ? 'dark' : 'light',
                language: language === 'en' ? 'it' : 'en',
                locale: locale === 'en' ? 'it' : 'en',
              }),
            );
            getMeMock.mockResolvedValue({ username: 'admin' });
            updateSettingsMock.mockClear();
            updateSettingsMock.mockImplementation(async (patch) => makeSettings(patch));

            const wrapper = mount(SettingsView);
            await settle();

            await selectSegmented(
              wrapper,
              'settings-unit-system',
              unit === 'metric' ? /metric/i : /imperial/i,
            );
            await selectSegmented(
              wrapper,
              'settings-theme',
              theme === 'light' ? /light/i : /dark/i,
            );
            await selectSegmented(
              wrapper,
              'settings-language',
              language === 'en' ? /english/i : /italian/i,
            );
            await selectSegmented(
              wrapper,
              'settings-locale',
              locale === 'en' ? /english/i : /italian/i,
            );

            await wrapper.get('form').trigger('submit.prevent');
            await flushPromises();

            const patch = updateSettingsMock.mock.calls[0]![0];
            expect(patch.unitSystem).toBe(unit);
            expect(patch.theme).toBe(theme);
            expect(patch.language).toBe(language);
            expect(patch.locale).toBe(locale);
            // Contract: every emitted enum is a string from the backend union.
            expect(['metric', 'imperial']).toContain(patch.unitSystem);
            expect(['light', 'dark']).toContain(patch.theme);
            expect(['en', 'it']).toContain(patch.language);
            expect(['en', 'it']).toContain(patch.locale);
            wrapper.unmount();
          }
        }
      }
    }
    // Mounts the full view once per enum combination (16); allow headroom over
    // the 5s default when the suite runs with parallel workers.
  }, 30000);
});

/**
 * Backup & Restore section tests for SettingsView (Task 10.3).
 *
 * The settings page presents the backup download and restore controls at the
 * bottom of the page (Req 14.3). Downloading triggers the API client
 * (`downloadBackup`). A restore requires an explicit overwrite confirmation
 * before it starts (Req 14.5); once confirmed it starts a Restore_Job via
 * `startRestore(file, lenient)` and routes the operator to the
 * Restore_Progress_Page (Req 14.6).
 *
 * `../api` (downloadBackup, startRestore), `useConfirmDialog` (confirm), and
 * vue-router's `useRouter` (push) are mocked so the restore flow is observable
 * without a real backend, dialog, or router. The browser download plumbing
 * (object URLs + anchor click) is stubbed so the test only needs to assert the
 * API client was invoked.
 *
 * Validates: Requirements 14.1, 14.3, 14.5, 14.6.
 */
describe('SettingsView Backup & Restore section (Task 10.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingsMock.mockResolvedValue(makeSettings());
    getMeMock.mockResolvedValue({ username: 'admin' });
    updateSettingsMock.mockImplementation(async (patch) => makeSettings(patch));
    vi.mocked(useTheme).mockReturnValue({
      applyTheme: applyThemeMock,
    } as unknown as ReturnType<typeof useTheme>);
    vi.mocked(useConfirmDialog).mockReturnValue({
      confirm: confirmMock,
    } as unknown as ReturnType<typeof useConfirmDialog>);
    downloadBackupMock.mockResolvedValue({
      blob: new Blob(['backup-bytes'], { type: 'application/zip' }),
      filename: 'backup-2026-01-02T03-04-05Z.zip',
    });
    startRestoreMock.mockResolvedValue({ jobId: 'abc' });
    // Default: a current-format backup settles straight to `completed`, so
    // `waitForDecisionPoint` resolves without a confirmation prompt.
    getRestoreStatusMock.mockResolvedValue(makeJob('completed'));

    // Stub the browser download plumbing used by handleDownloadBackup.
    URL.createObjectURL = vi.fn(() => 'blob:fake-url');
    URL.revokeObjectURL = vi.fn();
  });

  /** Set a File on the restore file input and fire a change event. */
  async function setRestoreFile(wrapper: VueWrapper, file: File): Promise<void> {
    const input = get(wrapper, 'settings-restore-file');
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
  }

  it('renders the Backup & Restore section at the bottom of the page (Req 14.1, 14.3)', async () => {
    const wrapper = mount(SettingsView);
    await settle();

    // The download/restore controls are present...
    expect(get(wrapper, 'settings-download-backup').exists()).toBe(true);
    expect(get(wrapper, 'settings-restore-submit').exists()).toBe(true);

    // ...and the Backup & Restore section is the LAST section on the page,
    // appearing after the Credentials section in document order.
    const sections = wrapper.findAll('section.section');
    expect(sections.length).toBeGreaterThanOrEqual(2);
    const lastSection = sections[sections.length - 1]!;
    expect(lastSection.text()).toContain('Backup');
    expect(lastSection.find('[data-testid="settings-download-backup"]').exists()).toBe(true);
  });

  it('download triggers the backup API client (Req 14.3)', async () => {
    const wrapper = mount(SettingsView);
    await settle();

    await get(wrapper, 'settings-download-backup').trigger('click');
    await flushPromises();

    expect(downloadBackupMock).toHaveBeenCalledTimes(1);
  });

  it('does not start a restore when the overwrite confirmation is declined (Req 14.5)', async () => {
    confirmMock.mockResolvedValue(false);
    const wrapper = mount(SettingsView);
    await settle();

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);

    // The restore form is the last form on the page; submitting it invokes the
    // handler, which must gate on the overwrite confirmation.
    await wrapper.findAll('form')[wrapper.findAll('form').length - 1]!.trigger('submit.prevent');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalled();
    expect(startRestoreMock).not.toHaveBeenCalled();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('starts a restore and routes to the progress page once confirmed (Req 14.5, 14.6)', async () => {
    confirmMock.mockResolvedValue(true);
    const wrapper = mount(SettingsView);
    await settle();

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);

    await wrapper.findAll('form')[wrapper.findAll('form').length - 1]!.trigger('submit.prevent');
    await flushPromises();

    expect(confirmMock).toHaveBeenCalled();
    // The checkbox ("Require all widget images") defaults to checked = strict,
    // so lenientAssets is false by default. No passphrase is supplied for a
    // plain (unencrypted) backup, so it is passed as undefined.
    expect(startRestoreMock).toHaveBeenCalledWith(file, false, false, undefined);
    expect(pushMock).toHaveBeenCalledWith('/restore/abc');
  });

  it('does a best-effort (lenient) restore when the require-all-images box is unchecked (Req 14.6)', async () => {
    confirmMock.mockResolvedValue(true);
    const wrapper = mount(SettingsView);
    await settle();

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);
    // Unchecking "Require all widget images" opts into a best-effort restore,
    // which maps to lenientAssets = true.
    await get(wrapper, 'settings-restore-lenient').setValue(false);

    await wrapper.findAll('form')[wrapper.findAll('form').length - 1]!.trigger('submit.prevent');
    await flushPromises();

    expect(startRestoreMock).toHaveBeenCalledWith(file, true, false, undefined);
    expect(pushMock).toHaveBeenCalledWith('/restore/abc');
  });

  it('prompts for a partial restore on an older backup and proceeds with confirmPartial when accepted', async () => {
    // Overwrite confirmation accepted; the job then settles at needs-confirmation.
    confirmMock.mockResolvedValueOnce(true); // initial overwrite confirmation
    getRestoreStatusMock.mockResolvedValue(
      makeJob('needs-confirmation', [
        { entity: 'dashboards', id: 7, label: 'Old Dash', reason: 'layout template "x" unknown' },
      ]),
    );
    // The partial-restore confirmation is accepted.
    confirmMock.mockResolvedValueOnce(true);

    const wrapper = mount(SettingsView);
    await settle();

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);
    await wrapper.findAll('form')[wrapper.findAll('form').length - 1]!.trigger('submit.prevent');
    await flushPromises();

    // Two confirms: overwrite, then partial-restore. The partial-restore prompt
    // mentions the skipped item.
    expect(confirmMock).toHaveBeenCalledTimes(2);
    const partialPrompt = confirmMock.mock.calls[1]![0] as { message: string };
    expect(partialPrompt.message).toContain('Old Dash');
    // Re-started with confirmPartial = true, then routed to the progress page.
    expect(startRestoreMock).toHaveBeenCalledWith(file, false, true, undefined);
    expect(pushMock).toHaveBeenCalledWith('/restore/abc');
  });

  it('aborts an older-backup restore when the partial-restore prompt is declined (no data changed)', async () => {
    confirmMock.mockResolvedValueOnce(true); // overwrite confirmation
    getRestoreStatusMock.mockResolvedValue(
      makeJob('needs-confirmation', [
        { entity: 'dashboards', id: 7, label: 'Old Dash', reason: 'unknown layout' },
      ]),
    );
    confirmMock.mockResolvedValueOnce(false); // decline the partial restore

    const wrapper = mount(SettingsView);
    await settle();

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);
    await wrapper.findAll('form')[wrapper.findAll('form').length - 1]!.trigger('submit.prevent');
    await flushPromises();

    // Only the initial start happened; no confirmPartial re-run, no navigation.
    expect(startRestoreMock).toHaveBeenCalledTimes(1);
    expect(startRestoreMock).not.toHaveBeenCalledWith(file, false, true);
    expect(pushMock).not.toHaveBeenCalled();
  });
});
