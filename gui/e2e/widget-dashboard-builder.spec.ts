import { test, expect } from '@playwright/test';
import { ensureAuthenticated, navigate } from './helpers';
import { IMAGE_BASE } from './stack';

/**
 * Dashboard builder flow:
 * create a static_text widget → create a dashboard on the built-in Single
 * layout → assign the widget to slot 0 → render a live preview → create a
 * device and assign the dashboard in the creation wizard → change the default
 * dashboard from the device edit page → fetch the rendered image from the
 * LAN-only endpoint.
 */
test.describe('Admin GUI - Dashboard Builder', () => {
  const WIDGET_NAME = 'E2E Test Widget';
  const DASHBOARD_NAME = 'E2E Test Dashboard';
  const SECOND_DASHBOARD_NAME = 'E2E Second Dashboard';
  const DEVICE_NAME = 'Dashboard Test Device';

  test('create widget, build dashboard, assign to device, fetch image', async ({ page }) => {
    await ensureAuthenticated(page);

    // --- 1. Widget: create lands on the editor, where the text is set ---
    await navigate(page, 'Widgets');
    await page.getByTestId('create-widget-btn').click();
    await page.getByTestId('widget-name').fill(WIDGET_NAME);
    await page.getByTestId('widget-type').selectOption('static_text');
    await page.getByTestId('widget-submit').click();

    await expect(page).toHaveURL(/\/widgets\/\d+\/edit$/, { timeout: 10_000 });
    await page.getByTestId('widget-cfg-text').fill('Hello E2E Test!');
    await page.getByTestId('widget-save').click();
    await expect(page.getByTestId('shell-saved')).toBeVisible({ timeout: 10_000 });

    await navigate(page, 'Widgets');
    await expect(page.getByTestId('widget-table')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: `Edit widget ${WIDGET_NAME}` })).toBeVisible();

    // --- 2. Dashboards: one with the widget, one empty (for re-assignment) ---
    for (const name of [SECOND_DASHBOARD_NAME, DASHBOARD_NAME]) {
      await navigate(page, 'Dashboards');
      await page.getByTestId('create-dashboard-btn').click();
      await page.getByTestId('dashboard-name').fill(name);
      await page.getByTestId('dashboard-layout').selectOption({ label: 'Single (built-in)' });
      await page.getByTestId('dashboard-submit').click();
      await expect(page).toHaveURL(/\/dashboards\/\d+\/edit$/, { timeout: 10_000 });
    }

    // --- 3. Assign the widget to slot 0 (selecting assigns immediately) ---
    await expect(page.getByTestId('slot-grid')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('slot-0-select').selectOption({ label: `${WIDGET_NAME} (static_text)` });
    await expect(page.getByTestId('slot-0-remove')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('slot-0')).toContainText(WIDGET_NAME);

    // --- 4. Live preview on the generic device renders a real image ---
    await page.getByTestId('dashboard-preview-btn').click();
    const preview = page.getByTestId('dashboard-preview').locator('img');
    await expect(preview).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth), {
        timeout: 30_000,
      })
      .toBeGreaterThan(0);

    // --- 5. Device: pick the dashboard in the creation wizard ---
    await navigate(page, 'Devices');
    await page.getByTestId('create-device-btn').click();
    await page.getByTestId('device-name').fill(DEVICE_NAME);
    await page.getByTestId('device-width').fill('800');
    await page.getByTestId('device-height').fill('480');
    await page.getByTestId('device-submit').click();

    await expect(page.getByTestId('assign-step')).toBeVisible({ timeout: 10_000 });
    await page
      .locator('[data-testid^="dashboard-option-"]', { hasText: SECOND_DASHBOARD_NAME })
      .click();
    await page.getByTestId('assign-continue-btn').click();

    await expect(page.getByTestId('api-key-display')).toBeVisible({ timeout: 10_000 });
    const deviceToken = (await page.getByTestId('api-key-value').textContent())?.trim() ?? '';
    expect(deviceToken.length).toBeGreaterThan(10);

    // --- 6. Switch the page-0 default from the device edit page ---
    await page.getByTestId('go-to-devices-btn').click();
    await page
      .getByRole('row', { name: new RegExp(DEVICE_NAME) })
      .getByTestId('edit-device-btn')
      .click();

    const assignSelect = page.getByTestId('assign-dashboard-select');
    await expect(assignSelect).toBeVisible({ timeout: 10_000 });
    const optionValue = await assignSelect
      .locator('option', { hasText: DASHBOARD_NAME })
      .getAttribute('value');
    expect(optionValue).toBeTruthy();
    await assignSelect.selectOption(optionValue!);
    await page.getByTestId('assign-dashboard-btn').click();
    await expect(page.getByText('Dashboard assigned successfully')).toBeVisible({
      timeout: 10_000,
    });

    // --- 7. The LAN-only endpoint renders the device image ---
    const imageResponse = await page.request.get(
      `${IMAGE_BASE}/image?device_token=${encodeURIComponent(deviceToken)}`,
      { timeout: 60_000 },
    );
    expect(imageResponse.status()).toBe(200);
    expect(imageResponse.headers()['content-type']).toBe('image/png');
    const body = await imageResponse.body();
    expect(body.length).toBeGreaterThan(100);
    expect([...body.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});
