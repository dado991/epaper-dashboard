import { test, expect } from '@playwright/test';

/**
 * E2E test covering the full flow:
 * Setup wizard -> Login -> Create device -> See device token once -> Reload list -> Token not shown.
 *
 * Prerequisites:
 * - The backend must be running on port 8080 with a fresh (empty) database.
 * - The Vite dev server must be running on port 5173 proxying /api to the backend.
 *
 * These are handled by the playwright.config.ts webServer configuration and a test
 * setup script. For CI, start the backend before running this test.
 */

test.describe('Admin GUI - Setup and Device Management', () => {
  const ADMIN_USERNAME = 'admin';
  const ADMIN_PASSWORD = 'TestPass123!';
  const DEVICE_NAME = 'E2E Test Device';

  test('setup -> login -> create device -> see device token once -> list hides token', async ({
    page,
  }) => {
    // 1. Navigate to the app — should redirect to setup wizard since DB is fresh
    await page.goto('/');
    await expect(page.getByTestId('setup-username')).toBeVisible({ timeout: 15_000 });

    // 2. Complete the setup wizard
    await page.getByTestId('setup-username').fill(ADMIN_USERNAME);
    await page.getByTestId('setup-password').fill(ADMIN_PASSWORD);
    await page.getByTestId('setup-password-confirm').fill(ADMIN_PASSWORD);
    // Timezone is pre-selected, unit system defaults to metric — leave as-is
    await page.getByTestId('setup-submit').click();

    // 3. Should be redirected to login screen
    await expect(page.getByTestId('login-username')).toBeVisible({ timeout: 10_000 });

    // 4. Login
    await page.getByTestId('login-username').fill(ADMIN_USERNAME);
    await page.getByTestId('login-password').fill(ADMIN_PASSWORD);
    await page.getByTestId('login-submit').click();

    // 5. Should be on device list
    await expect(page.getByTestId('create-device-btn')).toBeVisible({ timeout: 10_000 });

    // 6. Create a new device
    await page.getByTestId('create-device-btn').click();
    await expect(page.getByTestId('device-name')).toBeVisible({ timeout: 5_000 });

    await page.getByTestId('device-name').fill(DEVICE_NAME);
    await page.getByTestId('device-width').fill('800');
    await page.getByTestId('device-height').fill('480');
    // Orientation and color mode use defaults (landscape, monochrome)
    await page.getByTestId('device-submit').click();

    // 7. Device token should be displayed
    await expect(page.getByTestId('api-key-display')).toBeVisible({ timeout: 10_000 });
    const tokenValue = await page.getByTestId('api-key-value').textContent();
    expect(tokenValue).toBeTruthy();
    expect(tokenValue!.length).toBeGreaterThan(10);

    // 8. Navigate to device list
    await page.getByTestId('go-to-devices-btn').click();
    await expect(page.getByTestId('device-table')).toBeVisible({ timeout: 10_000 });

    // 9. Verify the device appears in the list
    const deviceRow = page.locator('tr', { hasText: DEVICE_NAME });
    await expect(deviceRow).toBeVisible();

    // 10. Verify the device token is NOT shown anywhere on the device list page
    const pageContent = await page.textContent('body');
    expect(pageContent).not.toContain(tokenValue);

    // 11. Reload the page to confirm token is truly gone
    await page.reload();
    await expect(page.getByTestId('device-table')).toBeVisible({ timeout: 10_000 });
    const reloadedContent = await page.textContent('body');
    expect(reloadedContent).not.toContain(tokenValue);
  });
});
