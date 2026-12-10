import { expect, test } from '@playwright/test';

// PD-210 (Phase 32-DX, E1): `/` is the public landing page and the Deck lives at `/app`. The prerendered HTML of `/`
// already carries the landing markup (no JavaScript needed), and the browser app renders the same page outside the shell.

test('the prerendered / HTML contains the landing content without JavaScript', async ({ request }) => {
  const html = await (await request.get('/')).text();
  expect(html).toContain('<h1');
  expect(html).toContain('DUDE-DevTools');
  expect(html).toContain('Open DUDE-DevTools');
  expect(html).toContain('Your everyday developer toolbox.');
  expect(html).toContain('Hundreds of tools. One workspace. Your data stays yours.');
});

test('/ shows the landing page with no sidebar, and Open DUDE-DevTools goes to the Deck at /app', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: 'Your everyday developer toolbox.' })).toBeVisible();
  await expect(page.locator('app-landing-page')).toBeVisible();
  await expect(page.locator('app-sidebar')).toHaveCount(0);

  await page.getByRole('link', { name: 'Open DUDE-DevTools' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.locator('app-sidebar')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
});

test('/app opens the Deck directly and the sidebar logo returns to it', async ({ page }) => {
  await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  await page.goto('/tools/json');
  await page.getByRole('link', { name: 'DUDE-DevTools home' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
});
