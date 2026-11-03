import { test, expect, type Page } from '@playwright/test';
import { ensureAuthenticated } from './helpers';

/**
 * E2E test for the Flexible Layouts divider-editor flow:
 * Layouts list (built-ins, no customs yet) -> "+ New Layout" -> pick the `2x1`
 * base preset on the preset page -> drag the column divider and assert the
 * track percentages / preview update with 5% snapping held within [10, 90] ->
 * enter a numeric percentage and assert the complementary track updates ->
 * Create -> the layout is listed as a custom layout with Edit/Delete actions.
 *
 * Requirements: 5.3 (drag updates tracks + preview), 5.5 (snap to 5% steps),
 * 5.7 (held within the [10, 90] Minimum_Region_Size bounds), plus the numeric
 * complement behaviour.
 */

test.describe('Admin GUI - Layout Divider Editor', () => {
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

  test('create custom layout: drag divider snaps, numeric entry complements, save lists it', async ({
    page,
  }) => {
    // --- 1. Authenticate (setup wizard on a fresh DB, then login) ---
    await ensureAuthenticated(page);

    // --- 2. Layouts list: seeded built-ins, no custom layouts yet ---
    await page.goto('/layouts');
    await expect(page.getByTestId('layouts-table')).toBeVisible({ timeout: 10_000 });
    expect(await page.getByTestId('builtin-badge').count()).toBeGreaterThan(0);

    // --- 3. New layout: choose the multi-track base preset ---
    await page.getByTestId('create-layout-btn').click();
    await page.getByTestId(`preset-choice-${BASE_PRESET}`).click();
    await expect(page).toHaveURL(new RegExp(`/layouts/new/${BASE_PRESET}$`));
    await expect(page.getByTestId('divider-editor')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('layout-base-preset-label')).toHaveText('2 Columns');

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

    // --- 4. Drag the column divider and assert snapping + bounds (5.3/5.5/5.7) ---
    const handle = page.getByTestId('column-divider-0');
    const previewRect = page.getByTestId('preview-rect');
    const slot0 = page.getByTestId('preview-slot-0');
    const slot1 = page.getByTestId('preview-slot-1');
    await expect(previewRect).toBeVisible();
    await expect(slot0).toBeVisible();
    await expect(slot1).toBeVisible();

    // The drag is measured against the column bar that holds the handle (the
    // preview sits elsewhere — beside the controls on wide screens).
    const columnBar = page.getByTestId('axis-column').locator('.de-axis__bar');
    const handleBox = await handle.boundingBox();
    const barBox = await columnBar.boundingBox();
    if (!handleBox || !barBox) {
      throw new Error('divider handle / column bar not laid out');
    }

    // Record the preview's first slot width before dragging so we can assert
    // the preview actually reflows (Req 5.3 — preview updates with the drag).
    const slot0Before = await slot0.boundingBox();

    // Drag the handle leftward to roughly the first quarter of the column bar.
    // The exact landing percentage depends on the bar width, so we assert the
    // *invariants* the requirements guarantee rather than a hard-coded value:
    // snapped to a 5% step and held within [10, 90].
    await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(barBox.x + barBox.width * 0.25, handleBox.y + handleBox.height / 2, {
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

    // --- 5. Enter a numeric percentage and assert the complement updates ---
    const input0 = page.getByTestId('column-input-0');
    await input0.fill('70');
    await input0.blur();

    await expect(page.getByTestId('column-input-0')).toHaveValue('70');
    // The complementary track is 100 − 70 = 30 (Req 5.4 / complement).
    await expect(page.getByTestId('column-input-1')).toHaveValue('30');

    // --- 6. Save the layout: back on the list, as a custom layout ---
    await page.getByTestId('layout-create-submit').click();
    await expect(page).toHaveURL(/\/layouts$/, { timeout: 10_000 });

    const row = page
      .getByTestId('layouts-table')
      .getByRole('row', { name: new RegExp(LAYOUT_NAME) });
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expect(row).toContainText('Custom');
    await expect(row.getByTestId('builtin-badge')).toHaveCount(0);
    // Custom layouts expose Edit + Delete affordances.
    await expect(row.locator('[data-testid^="layout-edit-"]')).toBeVisible();
    await expect(row.locator('[data-testid^="layout-delete-"]')).toBeVisible();
    await expect(page.getByTestId('custom-empty')).toHaveCount(0);
  });
});
