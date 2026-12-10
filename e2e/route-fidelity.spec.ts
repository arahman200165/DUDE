import { Page, expect, test } from '@playwright/test';

// GitHub Pages direct-route recovery (DUDE_PRD.md §10, §21 Phase 26 Item 11; custom domain, PD-206). On
// https://dudetools.top/ a cold hit on a route that is not prerendered gets GitHub Pages' 404 with the body of
// /404.html, a copy of the client-rendered shell (scripts/write-spa-fallbacks.mjs), so Angular boots on the
// requested URL and its router renders the route. The prerendered routes (`/`, `/tools/json`, ...) are served
// directly as 200 static pages and then replaced by the client app. A SW-controlled hit is answered with the
// cached shell (`/index.csr.html`) by ngsw. Either way the final URL must equal what was requested, including
// query and fragment. Share links (Item 12) carry tool input in the fragment, so fragment fidelity is
// load-bearing, not cosmetic.

const CASES: readonly { name: string; url: string; expected?: string }[] = [
  { name: 'plain tool route (prerendered)', url: '/tools/json' },
  { name: 'tool route that is not prerendered (404.html shell)', url: '/tools/base64' },
  { name: 'query with several params', url: '/history?tool=json&limit=5' },
  { name: 'fragment', url: '/tools/base64#section-2' },
  { name: 'share-link fragment', url: '/tools/base64#in=v1.q1YqS8wpTVWyUsrPS1WqBQA' },
  { name: 'query and fragment together', url: '/history?tool=json&x=a%26b#frag' },
  { name: 'tilde sequences in the query', url: '/history?tool=json&note=x~and~y' },
  { name: 'percent-encoded characters', url: '/history?tool=j%20son%2Fx' },
  { name: 'trailing slash', url: '/tools/json/', expected: '/tools/json' },
  // Browse Tools (Phase 30A) -- a bare hit and a filtered/sorted/viewed deep link must both survive
  // the same cold-load path as any other shell destination.
  { name: 'browse tools bare route', url: '/tools' },
  { name: 'browse tools filtered deep link', url: '/tools?q=jwt&category=security&sort=alpha&view=grid' },
];

const currentUrl = (page: Page) => page.evaluate(() => location.pathname + location.search + location.hash);

async function normalize(page: Page, url: string): Promise<string> {
  // Compare the way the browser itself would serialize the requested URL.
  return page.evaluate((raw) => {
    const parsed = new URL(raw, location.origin);
    return parsed.pathname + parsed.search + parsed.hash;
  }, url);
}

test.describe('cold load (no service worker: prerendered page or the 404.html application shell)', () => {
  for (const { name, url, expected } of CASES) {
    test(name, async ({ page }) => {
      await page.goto(url);
      await expect(page.locator('app-sidebar')).toBeVisible();
      await expect.poll(() => currentUrl(page)).toBe(await normalize(page, expected ?? url));
    });
  }
});

test.describe('service-worker controlled (ngsw navigation fallback)', () => {
  for (const { name, url, expected } of CASES) {
    test(name, async ({ page }) => {
      await page.goto('/app');
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 35_000 });
      await page.goto(url);
      await expect(page.locator('app-sidebar')).toBeVisible();
      await expect.poll(() => currentUrl(page)).toBe(await normalize(page, expected ?? url));
    });
  }

  for (const { route, path, name } of [
    { route: '/tools/folder-size-analyzer/', path: '/tools/folder-size-analyzer', name: 'Folder Size Analyzer' },
    { route: '/unknown-public-page/', path: '/', name: 'Your everyday developer toolbox.' },
  ]) {
    test(`caches ${route} on the first visit without another online navigation`, async ({ page, context }) => {
      const initialResponse = await page.goto(route);
      expect(initialResponse?.status()).toBe(404);
      const heading = page.getByRole('heading', { name, exact: true });
      await expect(heading).toBeVisible();
      await expect.poll(() => currentUrl(page)).toBe(path);
      await page.waitForFunction(() => performance.getEntriesByName('dude-first-visit-cached').length > 0, null, { timeout: 35_000 });

      await context.setOffline(true);
      try {
        expect((await page.reload())?.fromServiceWorker()).toBe(true);
        await expect(heading).toBeVisible();
        await expect.poll(() => currentUrl(page)).toBe(path);
      } finally {
        await context.setOffline(false);
      }
    });
  }

  test('offline deep link with query and fragment still resolves from cache', async ({ page, context }) => {
    await page.goto('/app');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 35_000 });
    // One controlled online load lets ngsw's driver initialize and assign this client a version
    // (as any real second visit would) before the network goes away.
    await page.reload();
    await page.goto('/history');
    await expect(page.locator('app-history-page')).toBeVisible();
    await context.setOffline(true);
    try {
      await page.goto('/history?tool=json#frag');
      await expect(page.locator('app-history-page')).toBeVisible();
      await expect.poll(() => currentUrl(page)).toBe('/history?tool=json#frag');
    } finally {
      await context.setOffline(false);
    }
  });

  test('offline, a never-visited shell page explains itself instead of a blank app', async ({ page, context }) => {
    await page.goto('/app');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 35_000 });
    await page.reload();
    await context.setOffline(true);
    try {
      await page.goto('/projects');
      await expect(page.locator('app-sidebar')).toBeVisible();
      await expect(page.getByRole('alert')).toContainText('Not available offline yet');
    } finally {
      await context.setOffline(false);
    }
  });
});
