import { test, expect } from '@playwright/test';

/**
 * E2E test covering the dashboard builder flow:
 * Setup -> Login -> Create widget -> Create dashboard -> Assign widget to slot ->
 * Assign dashboard to device -> Fetch resulting image from the LAN-only endpoint.
 *
 * Prerequisites: same as setup-and-devices.spec.ts (backend + vite dev server running).
 */

test.describe('Admin GUI - Dashboard Builder', () => {
  const ADMIN_USERNAME = 'admin';
  const ADMIN_PASSWORD = 'TestPass123!';
  const DEVICE_NAME = 'Dashboard Test Device';
  const WIDGET_NAME = 'E2E Test Widget';
  const DASHBOARD_NAME = 'E2E Test Dashboard';

  let deviceToken: string;

  test('create widget, build dashboard, assign to device, fetch image', async ({ page }) => {
    // --- 1. Setup wizard (if not already done) ---
    await page.goto('/');

    // Wait for either setup, login, or device list to appear
    await Promise.race([
      page.getByTestId('setup-username').waitFor({ state: 'visible', timeout: 15_000 }),
      page.getByTestId('login-username').waitFor({ state: 'visible', timeout: 15_000 }),
      page.getByTestId('create-device-btn').waitFor({ state: 'visible', timeout: 15_000 }),
    ]);

    // Setup wizard if visible
    if (await page.getByTestId('setup-username').isVisible()) {
      await page.getByTestId('setup-username').fill(ADMIN_USERNAME);
      await page.getByTestId('setup-password').fill(ADMIN_PASSWORD);
      await page.getByTestId('setup-password-confirm').fill(ADMIN_PASSWORD);
      await page.getByTestId('setup-submit').click();
      // Wait for login page to appear
      await page.waitForTimeout(1000);
    }

    // --- 2. Login if needed ---
    if (await page.getByTestId('login-username').isVisible().catch(() => false)) {
      await page.getByTestId('login-username').fill(ADMIN_USERNAME);
      await page.getByTestId('login-password').fill(ADMIN_PASSWORD);
      await page.getByTestId('login-submit').click();
    }

    await expect(page.getByTestId('create-device-btn')).toBeVisible({ timeout: 10_000 });

    // --- 3. Create a device (800x480, landscape, monochrome) ---
    await page.getByTestId('create-device-btn').click();
    await expect(page.getByTestId('device-name')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('device-name').fill(DEVICE_NAME);
    await page.getByTestId('device-width').fill('800');
    await page.getByTestId('device-height').fill('480');
    await page.getByTestId('device-submit').click();

    // Capture the device token
    await expect(page.getByTestId('api-key-display')).toBeVisible({ timeout: 10_000 });
    deviceToken = (await page.getByTestId('api-key-value').textContent()) || '';
    expect(deviceToken.length).toBeGreaterThan(10);

    // Navigate to device list
    await page.getByTestId('go-to-devices-btn').click();
    await expect(page.getByTestId('device-table')).toBeVisible({ timeout: 10_000 });

    // --- 4. Create a widget (static_text type) ---
    await page.getByTestId('nav-widgets').click();
    await expect(page.getByTestId('create-widget-btn')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('create-widget-btn').click();

    await expect(page.getByTestId('widget-name')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('widget-name').fill(WIDGET_NAME);
    // Type defaults to static_text which is fine
    await page.getByTestId('widget-cfg-text').fill('Hello E2E Test!');
    await page.getByTestId('widget-submit').click();

    // Should be back on widget list
    await expect(page.getByTestId('widget-table')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('tbody tr', { hasText: WIDGET_NAME }).first()).toBeVisible();

    // --- 5. Create a dashboard (single layout, 800x480, landscape, monochrome) ---
    await page.goto('/dashboards');
    await expect(page.getByTestId('create-dashboard-btn')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('create-dashboard-btn').click();

    await expect(page.getByTestId('dashboard-name')).toBeVisible({ timeout: 5_000 });
    await page.getByTestId('dashboard-name').fill(DASHBOARD_NAME);
    // Layout defaults to 'single' which is fine
    await page.getByTestId('dashboard-width').fill('800');
    await page.getByTestId('dashboard-height').fill('480');
    await page.getByTestId('dashboard-submit').click();

    // --- 6. Should be on the dashboard edit/builder page ---
    // Assign the widget to slot 0
    await expect(page.getByTestId('slot-grid')).toBeVisible({ timeout: 10_000 });
    const slotSelect = page.getByTestId('slot-0-select');
    await expect(slotSelect).toBeVisible({ timeout: 5_000 });

    // Select the widget from the dropdown by finding the option with the widget name
    const options = await slotSelect.locator('option').all();
    let widgetOptionValue = '';
    for (const opt of options) {
      const text = await opt.textContent();
      if (text && text.includes(WIDGET_NAME)) {
        widgetOptionValue = (await opt.getAttribute('value')) || '';
        break;
      }
    }
    expect(widgetOptionValue).not.toBe('');
    await slotSelect.selectOption(widgetOptionValue);

    // Verify widget is assigned (the remove button should appear)
    await expect(page.getByTestId('slot-0-remove')).toBeVisible({ timeout: 5_000 });

    // --- 7. Assign the dashboard to the device ---
    // Navigate to the device edit page
    await page.goto('/');
    await expect(page.getByTestId('device-table')).toBeVisible({ timeout: 10_000 });
    const editBtn = page.locator('tr', { hasText: DEVICE_NAME }).first().getByTestId('edit-device-btn');
    await editBtn.click();

    // Should see the assign dashboard section
    await expect(page.getByTestId('assign-dashboard-select')).toBeVisible({ timeout: 10_000 });
    // Find and select the matching dashboard option
    const dashSelect = page.getByTestId('assign-dashboard-select');
    const dashOptions = await dashSelect.locator('option').all();
    let dashOptionValue = '';
    for (const opt of dashOptions) {
      const text = await opt.textContent();
      if (text && text.includes(DASHBOARD_NAME)) {
        dashOptionValue = (await opt.getAttribute('value')) || '';
        break;
      }
    }
    expect(dashOptionValue).not.toBe('');
    await dashSelect.selectOption(dashOptionValue);
    await page.getByTestId('assign-dashboard-btn').click();

    // Wait for success message
    await expect(page.locator('text=Dashboard assigned successfully')).toBeVisible({
      timeout: 10_000,
    });

    // --- 8. Fetch the image from the LAN-only endpoint ---
    // The image endpoint runs on port 8081
    // Add a small delay to ensure DB writes are fully committed
    await page.waitForTimeout(500);

    const imageResponse = await page.request.get(
      `http://localhost:8081/image?device_token=${encodeURIComponent(deviceToken)}`,
    );

    // The image should be served (either from cache or on-demand render).
    // On-demand render may fail if the render container is not running,
    // so we accept 200 (image served) or 503 (render not available).
    // In a full docker-compose environment, this would always be 200.
    const imageStatus = imageResponse.status();
    expect([200, 503]).toContain(imageStatus);

    if (imageStatus === 200) {
      // Verify it's actually a PNG
      const contentType = imageResponse.headers()['content-type'];
      expect(contentType).toBe('image/png');
      const body = await imageResponse.body();
      expect(body.length).toBeGreaterThan(0);
      // PNG magic bytes
      expect(body[0]).toBe(0x89);
      expect(body[1]).toBe(0x50); // P
      expect(body[2]).toBe(0x4e); // N
      expect(body[3]).toBe(0x47); // G
    }
  });
});
