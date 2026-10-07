import { test, expect, type Page } from '@playwright/test';

/**
 * E2E test for the Flexible Layouts divider-editor flow (Task 13, optional):
 * Setup -> Login -> Layouts -> create a custom layout from a multi-track base
 * preset (`2x1`) -> drag a column divider and assert the track percentages /
 * preview update with 5% snapping held within [10, 90] -> enter a numeric
 * percentage and assert the complementary track updates -> Save -> assert the
 * layout appears in the layouts list as a custom layout.
 *
 * Requirements: 5.3 (drag updates tracks + preview), 5.5 (snap to 5% steps),
 * 5.7 (held within the [10, 90] Minimum_Region_Size bounds), plus the numeric
 * complement behaviour.
 *
 * Prerequisites (same as the other e2e specs): the backend (port 8080) and the
 * Vite dev server (port 5173, proxying /api) must be running — handled by the
 * playwright.config.ts webServer configuration against a fresh test DB. The
 * full stack must be up for this spec to execute.
 */

test.describe('Admin GUI - Layout Divider Editor', () => {
  const ADMIN_USERNAME = 'admin';
  const ADMIN_PASSWORD = 'TestPass123!';
  const LAYOUT_NAME = 'E2E Custom 2-Column Layout';

  /** The `2x1` base preset is 2 columns x 1 row, so it has exactly one
   * column divider (`column-divider-0`) between two editable tracks and no
   * row divider — the cleanest multi-track preset to exercise a drag. */
  const BASE_PRESET = '2x1';

  /** Reads the integer percentage currently shown in a track's numeric input. */
  async function readTrackPct(page: Page, testid: string): Promise<number> {
    const value = await page.getByTestId(testid).inputValue();
    return Number(value);
  }

  async function ensureAuthenticated(page: Page): Promise<void> {
    await page.goto('/');

    // Wait for setup, login, or the authenticated device list to appear.
    await Promise.race([
      page.getByTestId('setup-username').waitFor({ state: 'visible', timeout: 15_000 }),
      page.getByTestId('login-username').waitFor({ state: 'visible', timeout: 15_000 }),
      page.getByTestId('create-device-btn').waitFor({ state: 'visible', timeout: 15_000 }),
    ]);

    if (await page.getByTestId('setup-username').isVisible().catch(() => false)) {
      await page.getByTestId('setup-username').fill(ADMIN_USERNAME);
      await page.getByTestId('setup-password').fill(ADMIN_PASSWORD);
      await page.getByTestId('setup-password-confirm').fill(ADMIN_PASSWORD);
      await page.getByTestId('setup-submit').click();
      await page.getByTestId('login-username').waitFor({ state: 'visible', timeout: 10_000 });
    }

    if (await page.getByTestId('login-username').isVisible().catch(() => false)) {
      await page.getByTestId('login-username').fill(ADMIN_USERNAME);
      await page.getByTestId('login-password').fill(ADMIN_PASSWORD);
      await page.getByTestId('login-submit').click();
    }

    await expect(page.getByTestId('create-device-btn')).toBeVisible({ timeout: 10_000 });
  }

  test('create custom layout: drag divider snaps, numeric entry complements, save lists it', async ({
    page,
  }) => {
    // --- 1. Authenticate (setup wizard on a fresh DB, then login) ---
    await ensureAuthenticated(page);

    // --- 2. Open the layouts section and start a new custom layout ---
    await page.goto('/layouts');
    await expect(page.getByTestId('builtin-section')).toBeVisible({ timeout: 10_000 });

    await page.goto('/layouts/new');
    await expect(page.getByTestId('divider-editor')).toBeVisible({ timeout: 10_000 });

    // Choose the multi-track base preset. The AppSelect renders a native
    // <select> carrying the test id, so option values are the preset keys.
    await page.getByTestId('layout-base-preset').selectOption(BASE_PRESET);

    // The `2x1` preset exposes a single column divider and two column inputs.
    await expect(page.getByTestId('column-divider-0')).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId('column-input-0')).toBeVisible();
    await expect(page.getByTestId('column-input-1')).toBeVisible();
    // Equal-share seed for a 2-track axis.
    await expect(page.getByTestId('column-input-0')).toHaveValue('50');
    await expect(page.getByTestId('column-input-1')).toHaveValue('50');

    // Name field: the editor proposes a default on create; override it so the
    // saved layout is easy to find in the list.
    await page.getByTestId('layout-name').fill(LAYOUT_NAME);

    // --- 3. Drag the column divider and assert snapping + bounds (5.3/5.5/5.7) ---
    const handle = page.getByTestId('column-divider-0');
    const previewRect = page.getByTestId('preview-rect');
    const slot0 = page.getByTestId('preview-slot-0');
    const slot1 = page.getByTestId('preview-slot-1');
    await expect(previewRect).toBeVisible();
    await expect(slot0).toBeVisible();
    await expect(slot1).toBeVisible();

    const handleBox = await handle.boundingBox();
    const rectBox = await previewRect.boundingBox();
    if (!handleBox || !rectBox) {
      throw new Error('divider handle / preview rect not laid out');
    }

    // Record the preview's first slot width before dragging so we can assert
    // the preview actually reflows (Req 5.3 — preview updates with the drag).
    const slot0Before = await slot0.boundingBox();

    // Drag the handle leftward to roughly the first quarter of the column bar.
    // The exact landing percentage depends on the bar width, so we assert the
    // *invariants* the requirements guarantee rather than a hard-coded value:
    // snapped to a 5% step and held within [10, 90].
    await page.mouse.move(
      handleBox.x + handleBox.width / 2,
      handleBox.y + handleBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(rectBox.x + rectBox.width * 0.25, handleBox.y + handleBox.height / 2, {
      steps: 10,
    });
    await page.mouse.up();

    const col0AfterDrag = await readTrackPct(page, 'column-input-0');
    const col1AfterDrag = await readTrackPct(page, 'column-input-1');

    // Snap to 5% steps (Req 5.5).
    expect(col0AfterDrag % 5).toBe(0);
    expect(col1AfterDrag % 5).toBe(0);
    // Held within the Minimum_Region_Size bounds [10, 90] (Req 5.7).
    expect(col0AfterDrag).toBeGreaterThanOrEqual(10);
    expect(col0AfterDrag).toBeLessThanOrEqual(90);
    expect(col1AfterDrag).toBeGreaterThanOrEqual(10);
    expect(col1AfterDrag).toBeLessThanOrEqual(90);
    // The two complementary tracks of the pair sum to the whole axis.
    expect(col0AfterDrag + col1AfterDrag).toBe(100);
    // Dragging left should have narrowed the leading track below its 50% seed.
    expect(col0AfterDrag).toBeLessThan(50);

    // Preview reflowed: the first slot got narrower than its equal-share start.
    const slot0After = await slot0.boundingBox();
    if (slot0Before && slot0After) {
      expect(slot0After.width).toBeLessThan(slot0Before.width);
    }

    // --- 4. Enter a numeric percentage and assert the complement updates ---
    const input0 = page.getByTestId('column-input-0');
    await input0.fill('70');
    await input0.blur();

    await expect(page.getByTestId('column-input-0')).toHaveValue('70');
    // The complementary track is 100 − 70 = 30 (Req 5.4 / complement).
    await expect(page.getByTestId('column-input-1')).toHaveValue('30');

    // --- 5. Save the layout ---
    await page.getByTestId('layout-create-submit').click();

    // On success the create view routes back to /layouts.
    await expect(page.getByTestId('custom-section')).toBeVisible({ timeout: 10_000 });

    // --- 6. The new layout appears in the custom layouts list ---
    const customSection = page.getByTestId('custom-section');
    await expect(customSection.getByText(LAYOUT_NAME, { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    // And it is a custom layout (no built-in badge within its card).
    const customCard = customSection.locator('.card', { hasText: LAYOUT_NAME });
    await expect(customCard).toBeVisible();
    await expect(customCard.getByTestId('builtin-badge')).toHaveCount(0);
    // Custom layouts expose Edit + Delete affordances.
    await expect(customCard.locator('text=Edit')).toBeVisible();
  });
});
