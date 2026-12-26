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

async function openDocs(t, width = 1280, height = 900, options = {}) {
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
  await page.goto(`http://127.0.0.1:${server.port}/docs/`);
  if (options.disableScrollTargetGroup) {
    await page.addStyleTag({ content: '.docs-nav { scroll-target-group: none !important; }' });
  }
  await page.locator('.docs-nav a[aria-current="true"]').waitFor();
  return page;
}

test('highlights the visible documentation section with bold underline, native scroll-target-group, and synced aria-current', async (t) => {
  const page = await openDocs(t, 1280, 900);

  const nav = page.getByRole('navigation', { name: 'On this page' });
  await nav.waitFor();
  assert.equal(await nav.locator('ul > li > a').count(), 7);
  assert.equal(await nav.evaluate((el) => getComputedStyle(el).position), 'sticky');
  assert.equal(await page.locator('.docs-body').evaluate((el) => getComputedStyle(el).overflow), 'clip');

  // Target headings receive tabindex="-1" so anchor activation moves focus cleanly.
  assert.equal(await page.locator('#features').getAttribute('tabindex'), '-1');
  assert.equal(await page.locator('#development').getAttribute('tabindex'), '-1');

  // Active link is bold and underlined; inactive links are medium weight without underline.
  const initialStyles = await page.evaluate(() => {
    const active = document.querySelector('.docs-nav a[href="#features"]');
    const inactive = document.querySelector('.docs-nav a[href="#quick-start"]');
    return {
      activeTargetCurrent: active.matches(':target-current'),
      activeAriaCurrent: active.getAttribute('aria-current'),
      activeWeight: getComputedStyle(active).fontWeight,
      activeDecoration: getComputedStyle(active).textDecorationLine,
      inactiveTargetCurrent: inactive.matches(':target-current'),
      inactiveAriaCurrent: inactive.getAttribute('aria-current'),
      inactiveWeight: getComputedStyle(inactive).fontWeight,
      inactiveDecoration: getComputedStyle(inactive).textDecorationLine,
    };
  });
  assert.deepEqual(initialStyles, {
    activeTargetCurrent: true,
    activeAriaCurrent: 'true',
    activeWeight: '700',
    activeDecoration: 'underline',
    inactiveTargetCurrent: false,
    inactiveAriaCurrent: null,
    inactiveWeight: '500',
    inactiveDecoration: 'none',
  });

  // Scrolling through sections updates both :target-current and aria-current="true".
  await page.evaluate(() => {
    const heading = document.getElementById('real-world-recipes');
    window.scrollTo(0, heading.getBoundingClientRect().top + window.scrollY + 600);
  });
  await page.locator('.docs-nav a[href="#real-world-recipes"][aria-current="true"]').waitFor();
  assert.equal(await page.locator('.docs-nav a[href="#real-world-recipes"]').evaluate((el) => el.matches(':target-current')), true);
  assert.equal(await page.locator('.docs-nav a[aria-current="true"]').count(), 1);

  await page.evaluate(() => {
    const heading = document.getElementById('cli-arguments--options');
    window.scrollTo(0, heading.getBoundingClientRect().top + window.scrollY);
  });
  await page.locator('.docs-nav a[href="#cli-arguments--options"][aria-current="true"]').waitFor();
  assert.equal(await page.locator('.docs-nav a[href="#cli-arguments--options"]').evaluate((el) => el.matches(':target-current')), true);

  // Scrolling back up restores the earlier section.
  await page.evaluate(() => {
    const heading = document.getElementById('quick-start');
    window.scrollTo(0, heading.getBoundingClientRect().top + window.scrollY);
  });
  await page.locator('.docs-nav a[href="#quick-start"][aria-current="true"]').waitFor();
  assert.equal(await page.locator('.docs-nav a[href="#quick-start"]').evaluate((el) => el.matches(':target-current')), true);

  // Scrolling to the bottom activates the final section.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.locator('.docs-nav a[href="#development"][aria-current="true"]').waitFor();
  assert.equal(await page.locator('.docs-nav a[href="#development"]').evaluate((el) => el.matches(':target-current')), true);

  // Clicking a TOC link scrolls to and focuses the target heading.
  await nav.getByRole('link', { name: 'Real-World Recipes' }).click();
  await page.locator('.docs-nav a[href="#real-world-recipes"][aria-current="true"]').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'real-world-recipes');
});

test('falls back to IntersectionObserver and .target-current when scroll-target-group is unsupported', async (t) => {
  const page = await openDocs(t, 1280, 900, { disableScrollTargetGroup: true });

  const initial = await page.evaluate(() => {
    const active = document.querySelector('.docs-nav a[href="#features"]');
    return {
      hasClass: active.classList.contains('target-current'),
      ariaCurrent: active.getAttribute('aria-current'),
      weight: getComputedStyle(active).fontWeight,
      decoration: getComputedStyle(active).textDecorationLine,
    };
  });
  assert.deepEqual(initial, {
    hasClass: true,
    ariaCurrent: 'true',
    weight: '700',
    decoration: 'underline',
  });

  await page.evaluate(() => {
    const heading = document.getElementById('real-world-recipes');
    window.scrollTo(0, heading.getBoundingClientRect().top + window.scrollY + 800);
  });
  await page.locator('.docs-nav a[href="#real-world-recipes"].target-current[aria-current="true"]').waitFor();
  assert.equal(await page.locator('.docs-nav a.target-current').count(), 1);

  await page.evaluate(() => {
    const heading = document.getElementById('quick-start');
    window.scrollTo(0, heading.getBoundingClientRect().top + window.scrollY);
  });
  await page.locator('.docs-nav a[href="#quick-start"].target-current[aria-current="true"]').waitFor();

  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.locator('.docs-nav a[href="#development"].target-current[aria-current="true"]').waitFor();
});

test('renders docs navigation without horizontal overflow across desktop and mobile viewports', async (t) => {
  for (const width of [1280, 750, 390, 320]) {
    const page = await openDocs(t, width, 844);
    const metrics = await page.evaluate(() => ({
      navPosition: getComputedStyle(document.querySelector('.docs-nav')).position,
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      minLinkHeight: Math.min(
        ...[...document.querySelectorAll('.docs-nav a')].map((a) => a.getBoundingClientRect().height),
      ),
    }));
    assert.equal(metrics.navPosition, width > 750 ? 'sticky' : 'static');
    assert.equal(metrics.overflowX, 0, `unexpected horizontal overflow at ${width}px`);
    assert.ok(metrics.minLinkHeight >= 24, `link target height below 24px at ${width}px`);
  }
});
