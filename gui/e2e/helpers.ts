import { expect, type Page } from '@playwright/test';

/** Credentials shared by every spec (they share one stack). */
export const ADMIN_USERNAME = 'admin';
export const ADMIN_PASSWORD = 'TestPass123!';

/**
 * Lands on the authenticated device list, completing the setup wizard first
 * if this is the first spec to touch the fresh stack, then logging in.
 */
export async function ensureAuthenticated(page: Page): Promise<void> {
  await page.goto('/');

  const setup = page.getByTestId('setup-username');
  const login = page.getByTestId('login-username');
  const devices = page.getByTestId('create-device-btn');
  await expect(setup.or(login).or(devices)).toBeVisible({ timeout: 15_000 });

  if (await setup.isVisible()) {
    await setup.fill(ADMIN_USERNAME);
    await page.getByTestId('setup-password').fill(ADMIN_PASSWORD);
    await page.getByTestId('setup-password-confirm').fill(ADMIN_PASSWORD);
    await page.getByTestId('setup-submit').click();
    await expect(login).toBeVisible({ timeout: 10_000 });
  }

  if (await login.isVisible()) {
    await login.fill(ADMIN_USERNAME);
    await page.getByTestId('login-password').fill(ADMIN_PASSWORD);
    await page.getByTestId('login-submit').click();
  }

  await expect(devices).toBeVisible({ timeout: 10_000 });
}

/** Clicks a sidebar navigation entry by its label. */
export async function navigate(page: Page, label: string): Promise<void> {
  await page.locator('.sidebar-nav').getByText(label, { exact: true }).click();
}
