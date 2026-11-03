import { test, expect } from '@playwright/test';
import { ADMIN_PASSWORD, ADMIN_USERNAME } from './helpers';

/**
 * Setup wizard → login → create device (form → assign step → token) → token
 * shown once → device list never shows it.
 *
 * Runs first (file-name prefix) against the fresh e2e stack, so it is the spec
 * that sees the setup wizard.
 */
test.describe('Admin GUI - Setup and Device Management', () => {
  const DEVICE_NAME = 'E2E Test Device';

  test('setup -> login -> create device -> see device token once -> list hides token', async ({
    page,
  }) => {
    // 1. A fresh install routes to the setup wizard.
    await page.goto('/');
    await expect(page.getByTestId('setup-username')).toBeVisible({ timeout: 15_000 });

    // 2. Complete the wizard (timezone/unit/language keep their defaults).
    await page.getByTestId('setup-username').fill(ADMIN_USERNAME);
    await page.getByTestId('setup-password').fill(ADMIN_PASSWORD);
    await page.getByTestId('setup-password-confirm').fill(ADMIN_PASSWORD);
    await page.getByTestId('setup-submit').click();

    // 3. No auto-login: the wizard hands over to the login page.
    await expect(page.getByTestId('login-username')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('login-username').fill(ADMIN_USERNAME);
    await page.getByTestId('login-password').fill(ADMIN_PASSWORD);
    await page.getByTestId('login-submit').click();

    // 4. Device list (empty on a fresh install).
    await expect(page.getByTestId('create-device-btn')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('No devices yet.')).toBeVisible();

    // 5. Create a device with the default profile.
    await page.getByTestId('create-device-btn').click();
    await page.getByTestId('device-name').fill(DEVICE_NAME);
    await page.getByTestId('device-width').fill('800');
    await page.getByTestId('device-height').fill('480');
    await page.getByTestId('device-submit').click();

    // 6. Assign step: no dashboards exist yet, so only "Continue" is offered.
    await expect(page.getByTestId('assign-step')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('No compatible dashboards found.')).toBeVisible();
    await page.getByTestId('assign-skip-btn').click();

    // 7. The token is shown once, along with the ready-to-use image URL.
    await expect(page.getByTestId('api-key-display')).toBeVisible({ timeout: 10_000 });
    const tokenValue = (await page.getByTestId('api-key-value').textContent())?.trim() ?? '';
    expect(tokenValue.length).toBeGreaterThan(10);
    await expect(page.getByTestId('image-url-value')).toContainText(tokenValue);

    // 8. Back to the list: the device is there, the token is not.
    await page.getByTestId('go-to-devices-btn').click();
    await expect(page.getByTestId('device-table')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('row', { name: new RegExp(DEVICE_NAME) })).toBeVisible();
    expect(await page.textContent('body')).not.toContain(tokenValue);

    // 9. Still hidden after a reload.
    await page.reload();
    await expect(page.getByTestId('device-table')).toBeVisible({ timeout: 10_000 });
    expect(await page.textContent('body')).not.toContain(tokenValue);
  });
});
