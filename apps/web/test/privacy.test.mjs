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

async function openPrivacy(t, width = 1280, height = 900, options = {}) {
  const page = await browser.newPage({ viewport: { width, height } });
  t.after(() => page.close());
  if (options.disableScrollTargetGroup) {
    await page.addInitScript(() => {
      const originalSupports = CSS.supports.bind(CSS);
      CSS.supports = (...args) => {
        if (String(args[0] ?? '').includes('scroll-target-group')) return false;
        return originalSupports(...args);
      };
    });
  }
  await page.goto(`http://127.0.0.1:${server.port}/privacy/`);
  if (options.disableScrollTargetGroup) {
    await page.addStyleTag({ content: '.docs-nav { scroll-target-group: none !important; }' });
  }
  await page.locator('.docs-nav a[aria-current="true"]').waitFor();
  return page;
}

test('links legal notice, privacy policy, and MIT license from every page footer', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(() => page.close());

  for (const route of ['/', '/playground/', '/docs/', '/privacy/', '/legal-notice/']) {
    await page.goto(`http://127.0.0.1:${server.port}${route}`);

    const legalLink = page.locator('footer').getByRole('link', { name: 'Legal Notice' });
    await legalLink.waitFor();
    assert.equal(await legalLink.getAttribute('href'), '/legal-notice/');
    assert.equal(await legalLink.getAttribute('aria-current'), route === '/legal-notice/' ? 'page' : null);
    const legalBox = await legalLink.boundingBox();
    assert.ok(legalBox && legalBox.height >= 24, `footer legal link height below 24px on ${route}`);

    const footerLink = page.locator('footer').getByRole('link', { name: 'Privacy Policy' });
    await footerLink.waitFor();
    assert.equal(await footerLink.getAttribute('href'), '/privacy/');
    assert.equal(await footerLink.getAttribute('aria-current'), route === '/privacy/' ? 'page' : null);
    const box = await footerLink.boundingBox();
    assert.ok(box && box.height >= 24, `footer privacy link height below 24px on ${route}`);

    const licenseLink = page.locator('footer').getByRole('link', { name: 'MIT License' });
    await licenseLink.waitFor();
    assert.equal(
      await licenseLink.getAttribute('href'),
      'https://github.com/jstask82/sizes-scanner/blob/main/LICENSE',
    );
    const licenseBox = await licenseLink.boundingBox();
    assert.ok(licenseBox && licenseBox.height >= 24, `footer license link height below 24px on ${route}`);
  }
});

test('verifies privacy guarantees: zero cookies, zero browser storage, zero third-party requests', async (t) => {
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

  await page.goto(`${expectedOrigin}/privacy/`);
  await page.locator('.docs-nav a[aria-current="true"]').waitFor();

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
});

test('renders semantic German GDPR/TDDDG privacy content and working sticky TOC scrollspy', async (t) => {
  const page = await openPrivacy(t, 1280, 620);

  assert.equal(await page.title(), 'Privacy Policy · sizes-scanner');
  assert.equal(await page.locator('h1').count(), 1);
  assert.equal(await page.locator('address.contact-card').count(), 1);
  assert.equal(await page.locator('time[datetime="2026-12-27"]').count(), 1);
  assert.ok((await page.locator('[lang="de"]').count()) >= 2);
  assert.equal(
    await page.locator('#overview').getByRole('link', { name: 'playground' }).getAttribute('href'),
    '/playground/',
  );

  const bodyText = await page.locator('.docs-body').innerText();
  assert.doesNotMatch(
    bodyText,
    /(?:of|under|by|the|and|or|to|at|on)(?:Art\.|GitHub|EU-U\.S\.|github\.io|bfdi\.|apps\/)|[A-Za-z]\((?:Art\.|Verantwortlicher)/,
  );
  assert.doesNotMatch(bodyText, /Familjen Grotesk|IBM Plex|TDDDG|MStV|DDG/i);
  assert.equal(await page.locator('#software').count(), 0);

  const nav = page.getByRole('navigation', { name: 'On this page' });
  await nav.waitFor();
  assert.equal(await nav.locator('ul > li > a').count(), 7);
  assert.equal(await nav.evaluate((el) => getComputedStyle(el).position), 'sticky');

  assert.equal(await page.locator('#overview').getAttribute('tabindex'), '-1');
  assert.equal(await page.locator('#right-to-object').getAttribute('tabindex'), '-1');

  const initial = await page.evaluate(() => {
    const active = document.querySelector('.docs-nav a[href="#overview"]');
    return {
      targetCurrent: active.matches(':target-current'),
      ariaCurrent: active.getAttribute('aria-current'),
      weight: getComputedStyle(active).fontWeight,
      decoration: getComputedStyle(active).textDecorationLine,
    };
  });
  assert.deepEqual(initial, {
    targetCurrent: true,
    ariaCurrent: 'true',
    weight: '700',
    decoration: 'underline',
  });

  await nav.getByRole('link', { name: 'Hosting' }).click();
  await page.locator('.docs-nav a[href="#hosting"][aria-current="true"]').waitFor();
  assert.equal(
    await page.locator('.docs-nav a[href="#hosting"]').evaluate((el) => el.matches(':target-current')),
    true,
  );
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'hosting');

  await nav.getByRole('link', { name: 'Right to object (Art. 21)' }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'right-to-object');

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.locator('.docs-nav a[href="#changes"][aria-current="true"]').waitFor();
  assert.equal(
    await page.locator('.docs-nav a[href="#changes"]').evaluate((el) => el.matches(':target-current')),
    true,
  );
});

test('falls back to IntersectionObserver when scroll-target-group is unsupported', async (t) => {
  const page = await openPrivacy(t, 1280, 620, { disableScrollTargetGroup: true });

  assert.equal(
    await page.locator('.docs-nav a[href="#overview"]').evaluate((el) => el.classList.contains('target-current')),
    true,
  );

  await page.evaluate(() => {
    const section = document.getElementById('hosting');
    window.scrollTo(0, section.getBoundingClientRect().top + window.scrollY);
  });
  await page.locator('.docs-nav a[href="#hosting"].target-current[aria-current="true"]').waitFor();

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.locator('.docs-nav a[href="#changes"].target-current[aria-current="true"]').waitFor();
});

test('renders privacy page without horizontal overflow across desktop and mobile viewports', async (t) => {
  for (const width of [1280, 750, 390, 320]) {
    const page = await openPrivacy(t, width, 844);
    const metrics = await page.evaluate(() => ({
      navPosition: getComputedStyle(document.querySelector('.docs-nav')).position,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      minNavLinkHeight: Math.min(
        ...[...document.querySelectorAll('.docs-nav a')].map((a) => a.getBoundingClientRect().height),
      ),
      minFooterLinkHeight: Math.min(
        ...[...document.querySelectorAll('footer a')].map((a) => a.getBoundingClientRect().height),
      ),
    }));
    assert.equal(metrics.navPosition, width > 750 ? 'sticky' : 'static');
    assert.equal(metrics.overflowX, 0, `unexpected horizontal overflow at ${width}px`);
    assert.ok(metrics.minNavLinkHeight >= 24, `nav link target height below 24px at ${width}px`);
    assert.ok(metrics.minFooterLinkHeight >= 24, `footer link target height below 24px at ${width}px`);
  }
});

test('renders legal notice with shared contact details, zero cookies/requests, and no overflow', async (t) => {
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

  await page.goto(`${expectedOrigin}/privacy/`);
  const privacyContact = await page.locator('address.contact-card').innerText();

  await page.goto(`${expectedOrigin}/legal-notice/`);
  assert.equal(await page.title(), 'Legal Notice · sizes-scanner');
  assert.equal(await page.locator('h1').count(), 1);
  assert.equal(await page.locator('address.contact-card').innerText(), privacyContact);
  assert.equal(await page.locator('address.contact-card a[href^="mailto:"]').count(), 0);
  assert.ok((await page.locator('[lang="de"]').count()) >= 1);
  assert.doesNotMatch(await page.locator('main').innerText(), /MStV|DDG|TMG/);
  assert.deepEqual(externalRequests, []);

  for (const width of [1280, 750, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      minFooterLinkHeight: Math.min(
        ...[...document.querySelectorAll('footer a')].map((a) => a.getBoundingClientRect().height),
      ),
    }));
    assert.equal(metrics.overflowX, 0, `unexpected horizontal overflow on /legal-notice/ at ${width}px`);
    assert.ok(metrics.minFooterLinkHeight >= 24, `footer link height below 24px at ${width}px`);
  }
});
