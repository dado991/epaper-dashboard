import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import SetupWizard from './SetupWizard.vue';
import { postSetup, startRestore } from '../api';

/**
 * Contract-valid payload tests for Batch 4a — SetupWizard (Task 7.2).
 *
 * Property 4 (Control value contract round-trips — Validates: Requirements
 * 6.5, 7.3): each migrated control emits its correct value TYPE/enum and the
 * `postSetup(payload)` payload preserves the value-type/enum contract the
 * backend accepts. The assertion is about types/enums being preserved, NOT
 * byte-for-byte identical payloads.
 *
 * Migrated controls (Task 7.1):
 *   timezone   → AppCombobox (setup-timezone) → string
 *   unitSystem → AppSegmented (setup-unit-system) → 'metric'|'imperial'
 *   language   → AppSegmented (setup-language) → 'en'|'it'
 *   locale     → AppSegmented (setup-locale) → 'en'|'it'
 * username/password stay plain string inputs.
 *
 * `../api` (postSetup) and vue-router's `useRouter` are mocked so submission is
 * observable without a real backend or router.
 *
 * Requirements: 7.3, 9.1, 9.3.
 */

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    postSetup: vi.fn(),
    startRestore: vi.fn(),
  };
});

const replaceMock = vi.fn();
const pushMock = vi.fn();
vi.mock('vue-router', () => ({
  useRouter: () => ({ replace: replaceMock, push: pushMock }),
}));

const postSetupMock = vi.mocked(postSetup);
const startRestoreMock = vi.mocked(startRestore);

function get(wrapper: VueWrapper, testId: string) {
  return wrapper.get(`[data-testid="${testId}"]`);
}

/** Click the AppSegmented option whose accessible label matches `re`. */
async function selectSegmented(wrapper: VueWrapper, testId: string, re: RegExp): Promise<void> {
  const option = get(wrapper, testId)
    .findAll('[role="radio"]')
    .find((o) => re.test(o.text()) || re.test(o.attributes('aria-label') ?? ''));
  if (!option) throw new Error(`No option matching ${re} in ${testId}`);
  await option.trigger('click');
}

/** Set the AppCombobox value: focus to open, type the label, mousedown the match. */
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

/** Fill the required credential fields with a valid username + matching password. */
async function fillCredentials(wrapper: VueWrapper): Promise<void> {
  await get(wrapper, 'setup-username').setValue('admin');
  await get(wrapper, 'setup-password').setValue('password123');
  await get(wrapper, 'setup-password-confirm').setValue('password123');
}

describe('SetupWizard contract-valid payload (Batch 4a, Property 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    postSetupMock.mockResolvedValue({ id: 1, username: 'admin' });
  });

  it('submits string enums for unitSystem/language/locale and strings for timezone/username/password (Req 6.5, 7.3)', async () => {
    const wrapper = mount(SetupWizard);
    await flushPromises();

    await fillCredentials(wrapper);
    await selectCombobox(wrapper, 'setup-timezone', 'Europe/Rome');
    await selectSegmented(wrapper, 'setup-unit-system', /imperial/i);
    await selectSegmented(wrapper, 'setup-language', /italiano/i);
    await selectSegmented(wrapper, 'setup-locale', /italiano/i);

    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(postSetupMock).toHaveBeenCalledTimes(1);
    const payload = postSetupMock.mock.calls[0]![0];

    // Strings.
    expect(typeof payload.username).toBe('string');
    expect(typeof payload.password).toBe('string');
    expect(typeof payload.timezone).toBe('string');
    expect(payload.username).toBe('admin');
    expect(payload.password).toBe('password123');
    expect(payload.timezone).toBe('Europe/Rome');

    // Enums (strings drawn from the backend-accepted union).
    expect(typeof payload.unitSystem).toBe('string');
    expect(['metric', 'imperial']).toContain(payload.unitSystem);
    expect(payload.unitSystem).toBe('imperial');
    expect(['en', 'it']).toContain(payload.language);
    expect(payload.language).toBe('it');
    expect(['en', 'it']).toContain(payload.locale);
    expect(payload.locale).toBe('it');
  });

  it('keeps the payload contract-valid with defaults (no manual control changes) (Req 9.3)', async () => {
    const wrapper = mount(SetupWizard);
    await flushPromises();

    await fillCredentials(wrapper);
    await wrapper.get('form').trigger('submit.prevent');
    await flushPromises();

    expect(postSetupMock).toHaveBeenCalledTimes(1);
    const payload = postSetupMock.mock.calls[0]![0];
    expect(typeof payload.username).toBe('string');
    expect(typeof payload.password).toBe('string');
    expect(typeof payload.timezone).toBe('string');
    expect(payload.timezone.length).toBeGreaterThan(0);
    expect(['metric', 'imperial']).toContain(payload.unitSystem);
    expect(['en', 'it']).toContain(payload.language);
    expect(['en', 'it']).toContain(payload.locale);
  });

  // Property 4 (Control value contract round-trips) at the view level. The
  // enum input space is small and fully enumerable, so we exhaust every
  // unit/language/locale combination rather than mounting the view hundreds of
  // times. Each case asserts the submitted payload preserves the value
  // TYPE/enum contract the backend accepts (Property 4 — Validates:
  // Requirements 6.5, 7.3).
  it('Property 4: any chosen unit/language/locale enum round-trips as the correct string enum', async () => {
    const units = ['metric', 'imperial'] as const;
    const langs = ['en', 'it'] as const;
    const locales = ['en', 'it'] as const;

    for (const unit of units) {
      for (const language of langs) {
        for (const locale of locales) {
          postSetupMock.mockClear();
          postSetupMock.mockResolvedValue({ id: 1, username: 'admin' });

          const wrapper = mount(SetupWizard);
          await flushPromises();

          await fillCredentials(wrapper);
          await selectSegmented(
            wrapper,
            'setup-unit-system',
            unit === 'metric' ? /metric/i : /imperial/i,
          );
          await selectSegmented(
            wrapper,
            'setup-language',
            language === 'en' ? /english/i : /italiano/i,
          );
          await selectSegmented(
            wrapper,
            'setup-locale',
            locale === 'en' ? /english/i : /italiano/i,
          );

          await wrapper.get('form').trigger('submit.prevent');
          await flushPromises();

          const payload = postSetupMock.mock.calls[0]![0];
          expect(payload.unitSystem).toBe(unit);
          expect(payload.language).toBe(language);
          expect(payload.locale).toBe(locale);
          // Contract: enums are strings from the backend-accepted union.
          expect(['metric', 'imperial']).toContain(payload.unitSystem);
          expect(['en', 'it']).toContain(payload.language);
          expect(['en', 'it']).toContain(payload.locale);
          expect(typeof payload.timezone).toBe('string');
          wrapper.unmount();
        }
      }
    }
    // Mounts the full view once per enum combination (8); allow headroom over
    // the 5s default when the suite runs with parallel workers.
  }, 30000);
});

/**
 * Restore-path tests for SetupWizard (Task 10.3).
 *
 * The first-run wizard offers two paths — a fresh install and a restore from a
 * Backup_Archive (Req 14.1). Switching to the restore path reveals a sub-form
 * that accepts a backup file and a lenient-assets selection, starts a
 * Restore_Job via `startRestore(file, lenient)`, and routes the operator to the
 * Restore_Progress_Page (Req 14.6).
 *
 * `../api` (startRestore) and vue-router's `useRouter` (push) are mocked so the
 * restore submission and navigation are observable without a real backend or
 * router.
 *
 * Validates: Requirements 14.1, 14.6.
 */
describe('SetupWizard restore path (Task 10.3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    startRestoreMock.mockResolvedValue({ jobId: 'abc' });
  });

  /** Set a File on the restore file input and fire a change event. */
  async function setRestoreFile(wrapper: VueWrapper, file: File): Promise<void> {
    const input = get(wrapper, 'setup-restore-file');
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');
  }

  it('offers both the new-install and restore paths (Req 14.1)', async () => {
    const wrapper = mount(SetupWizard);
    await flushPromises();

    expect(get(wrapper, 'setup-mode-new').exists()).toBe(true);
    expect(get(wrapper, 'setup-mode-restore').exists()).toBe(true);
  });

  it('switching to restore mode reveals the restore sub-form', async () => {
    const wrapper = mount(SetupWizard);
    await flushPromises();

    // The restore sub-form is not present while the default new-install path is
    // selected.
    expect(wrapper.find('[data-testid="setup-restore-form"]').exists()).toBe(false);

    await get(wrapper, 'setup-mode-restore').trigger('click');

    expect(get(wrapper, 'setup-restore-form').exists()).toBe(true);
    expect(get(wrapper, 'setup-restore-file').exists()).toBe(true);
  });

  it('selecting a file and submitting starts a restore and routes to the progress page (Req 14.6)', async () => {
    const wrapper = mount(SetupWizard);
    await flushPromises();

    await get(wrapper, 'setup-mode-restore').trigger('click');

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);

    await get(wrapper, 'setup-restore-form').trigger('submit.prevent');
    await flushPromises();

    expect(startRestoreMock).toHaveBeenCalledTimes(1);
    // The "Require all widget images" box defaults to checked = strict, so
    // lenientAssets is false by default.
    expect(startRestoreMock).toHaveBeenCalledWith(file, false);
    expect(pushMock).toHaveBeenCalledWith('/restore/abc');
  });

  it('does a best-effort (lenient) restore when the require-all-images box is unchecked (Req 14.6)', async () => {
    const wrapper = mount(SetupWizard);
    await flushPromises();

    await get(wrapper, 'setup-mode-restore').trigger('click');

    const file = new File(['pk-zip-bytes'], 'backup.zip', { type: 'application/zip' });
    await setRestoreFile(wrapper, file);
    // Unchecking "Require all widget images" opts into a best-effort restore,
    // which maps to lenientAssets = true.
    await get(wrapper, 'setup-restore-lenient').setValue(false);

    await get(wrapper, 'setup-restore-form').trigger('submit.prevent');
    await flushPromises();

    expect(startRestoreMock).toHaveBeenCalledWith(file, true);
    expect(pushMock).toHaveBeenCalledWith('/restore/abc');
  });
});
