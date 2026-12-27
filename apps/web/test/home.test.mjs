import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { preview } from 'astro';
import { chromium } from 'playwright';

let server;
let browser;

before(async () => {
  server = await preview({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { host: '127.0.0.1', port: 0 },
    logLevel: 'silent',
  });
  browser = await chromium.launch();
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    await server?.stop();
  }
});

test('renders home page with hero audit card, navigation, CLI prerequisites, privacy guarantees, and playground links', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(() => page.close());

  const expectedOrigin = `http://127.0.0.1:${server.port}`;
  const externalRequests = [];
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(expectedOrigin) && !url.startsWith('data:')) {
      externalRequests.push(url);
    }
  });

  await page.goto(`${expectedOrigin}/`);

  assert.equal(await page.locator('h1').count(), 1);
  assert.match(await page.locator('h1').innerText(), /Audit HTML sizes & derive srcset widths\./);

  // Header marks home on brand link and routes Playground to /playground/
  assert.equal(await page.locator('header a.brand').getAttribute('aria-current'), 'page');
  const playgroundNav = page.locator('header nav').getByRole('link', { name: 'Playground' });
  assert.equal(await playgroundNav.getAttribute('href'), '/playground/');
  assert.equal(await playgroundNav.getAttribute('aria-current'), null);

  // Hero card displays genuine sizes-scanner derived values and links to /playground/
  const heroCard = page.locator('.hero-card');
  assert.match(await heroCard.innerText(), /960\s*px/);
  assert.match(await heroCard.innerText(), /\[256, 398, 618, 960, 1236, 1920\]/);
  assert.equal(
    await heroCard.getByRole('link', { name: /Inspect this example in the playground/i }).getAttribute('href'),
    '/playground/',
  );

  // Primary CTAs link cleanly to /playground/ and /docs/
  assert.equal(
    await page.locator('.hero-actions').getByRole('link', { name: 'Open Playground' }).getAttribute('href'),
    '/playground/',
  );
  assert.equal(
    await page.locator('.hero-actions').getByRole('link', { name: 'Read Documentation' }).getAttribute('href'),
    '/docs/',
  );

  // CLI preview uses npx and notes the Playwright + Chromium requirement
  assert.match(await page.locator('.cli-output').innerText(), /\$ npx sizes-scanner http:\/\/localhost:4321 --check/);
  assert.match(await page.locator('.install-note').innerText(), /playwright/i);
  assert.match(await page.locator('.cli-card-footer').innerText(), /playwright/i);

  // Zero cookies, storage, or third-party requests
  assert.deepEqual(externalRequests, []);
  const storageState = await page.evaluate(() => ({
    cookie: document.cookie,
    localStorageLength: window.localStorage.length,
    sessionStorageLength: window.sessionStorage.length,
  }));
  assert.deepEqual(storageState, {
    cookie: '',
    localStorageLength: 0,
    sessionStorageLength: 0,
  });

  // Navigating to /playground/ opens the interactive scanner playground and highlights Playground nav link
  await playgroundNav.click();
  await page.waitForURL(`${expectedOrigin}/playground/`);
  assert.equal(await page.locator('header nav').getByRole('link', { name: 'Playground' }).getAttribute('aria-current'), 'page');
  assert.equal(await page.locator('header a.brand').getAttribute('aria-current'), null);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();

  // Docs (rendered from README.md) links to the /playground/ subpage
  await page.goto(`${expectedOrigin}/docs/`);
  const readmePlaygroundLink = page.locator('.docs-body').getByRole('link', { name: 'Try the interactive playground' });
  assert.equal(
    await readmePlaygroundLink.getAttribute('href'),
    'https://jstask82.github.io/sizes-scanner/playground/',
  );
});

test('supports keyboard-accessible integration tabs and clipboard copy buttons on home page', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(() => page.close());
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  await page.goto(`http://127.0.0.1:${server.port}/`);

  // Copy install command
  const installCopy = page.getByRole('button', { name: 'Copy install command' });
  await installCopy.click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'npm i -D sizes-scanner');
  assert.equal(await installCopy.getAttribute('data-copied'), 'true');

  // Switch integration tabs via keyboard (selection follows focus) and click
  const cliTab = page.getByRole('tab', { name: 'CLI' });
  const pwTab = page.getByRole('tab', { name: 'Playwright' });
  const buildTab = page.getByRole('tab', { name: 'Library' });

  assert.equal(await cliTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#integration-panel-playwright').getAttribute('hidden'), 'until-found');

  await cliTab.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await pwTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#integration-panel-playwright').getAttribute('hidden'), null);
  assert.equal(await page.locator('#integration-panel-cli').getAttribute('hidden'), 'until-found');

  await page.keyboard.press('End');
  assert.equal(await buildTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#integration-panel-build').getAttribute('hidden'), null);

  await page.getByRole('button', { name: 'Copy Library example' }).click();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /deriveWidthsFromSizes\(sizes\)/);

  await buildTab.focus();
  await page.keyboard.press('Home');
  assert.equal(await cliTab.getAttribute('aria-selected'), 'true');
});

test('renders home page without horizontal overflow across desktop, tablet, and mobile viewports', async (t) => {
  for (const width of [1280, 960, 768, 390, 320]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    t.after(() => page.close());
    await page.goto(`http://127.0.0.1:${server.port}/`);

    const metrics = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      featureCardCount: document.querySelectorAll('.feature-card').length,
      minActionHeight: Math.min(
        ...[...document.querySelectorAll('.hero-actions a, .home-cta-actions a')].map(
          (el) => el.getBoundingClientRect().height,
        ),
      ),
    }));
    assert.equal(metrics.overflowX, 0, `unexpected horizontal overflow on / at ${width}px`);
    assert.equal(metrics.featureCardCount, 6);
    assert.ok(metrics.minActionHeight >= 40, `CTA button height too small at ${width}px`);
  }
});
