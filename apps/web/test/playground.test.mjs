import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { preview } from 'astro';
import { chromium } from 'playwright';
import { deriveMaxWidthFromSizes, deriveWidthsFromSizes } from 'sizes-scanner';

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

async function openPlayground(t, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  t.after(() => page.close());
  await page.goto(`http://127.0.0.1:${server.port}`);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  return page;
}

test('allows DevTools to observe preview paints while blocking scripts in the markup', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  // Reproduce the DevTools callback in headless Chromium, before the first paint.
  await page.addInitScript(() => {
    if (window !== window.top) {
      new PerformanceObserver(() => console.debug('Frame painted')).observe({ type: 'paint' });
    }
  });
  const paint = page.waitForEvent('console', (message) =>
    message.type() === 'error' || message.text() === 'Frame painted',
  );
  await page.goto(`http://127.0.0.1:${server.port}`);
  assert.equal((await paint).text(), 'Frame painted');
  assert.equal(await page.locator('#measurement-host iframe').getAttribute('sandbox'), 'allow-same-origin');

  const executed = await page.frameLocator('#preview-frame-host iframe').locator('body').evaluate((body) => {
    const script = document.createElement('script');
    script.textContent = 'document.currentScript.dataset.executed = "yes"';
    body.append(script);
    return script.hasAttribute('data-executed');
  });
  assert.equal(executed, false);
});

test('loads images under the content security policy in both frames', async (t) => {
  const page = await openPlayground(t, 1280);
  for (const selector of ['#measurement-host iframe', '#preview-frame-host iframe']) {
    const frame = page.frameLocator(selector);
    for (const imageSelector of ['.example-logo', '.image', '.card-image']) {
      await frame.locator(imageSelector).evaluate(async (image) => {
        if (!image.complete) await new Promise((resolve) => {
          image.addEventListener('load', resolve, { once: true });
          image.addEventListener('error', resolve, { once: true });
        });
      });
      assert.ok(await frame.locator(imageSelector).evaluate((image) => image.naturalWidth > 0));
    }
    assert.match(await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), /img-src https?:\/\/127\.0\.0\.1:\d+ data:/);
  }
});

test('only the visible preview fetches image files, including during rescans', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
  t.after(() => page.close());
  const requests = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/images/')) requests.push(request);
  });
  await page.goto(`http://127.0.0.1:${server.port}`);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  const preview = page.frameLocator('#preview-frame-host iframe');
  await preview.locator('img').evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
  const measurement = page.frameLocator('#measurement-host iframe');
  assert.equal(await measurement.locator('img[srcset], link[rel="preload"]').count(), 0);
  assert.equal(await measurement.locator('.image').evaluate((image) => getComputedStyle(image).backgroundImage), 'none');

  const iframe = await page.locator('#preview-frame-host iframe').elementHandle();
  const previewFrame = await iframe.contentFrame();
  assert.ok(requests.every((request) => request.frame() === previewFrame));
  const files = requests.map((request) => new URL(request.url()).pathname);
  assert.deepEqual(files.sort(), [
    '/images/alpine-pixel-logo.png',
    '/images/alpine-ridge-1600.webp',
    '/images/alpine-ridge-placeholder-960.avif',
    '/images/alpine-trail-800.webp',
  ]);
  const initialCount = requests.length;
  await page.getByRole('radio', { name: 'rem', exact: true }).check();
  await page.locator('[data-suggested-sizes]').filter({ hasText: 'rem' }).first().waitFor();
  assert.equal(requests.length, initialCount);
});

test('checks auto fallbacks and updates widths for selected pixel densities', async (t) => {
  const page = await openPlayground(t, 1280);
  const card = page.locator('.image-result[data-selector=".card-image"]');
  await page.getByRole('group', { name: 'Card sizes attribute' }).getByLabel('Auto', { exact: true }).check();
  await page.getByLabel('Require auto fallback').check();
  await card.locator('[data-image-status]').filter({ hasText: 'Warning: Attribute missing' }).waitFor();
  assert.match(await card.locator('[data-audit-note]').textContent(), /no fallback/i);
  assert.match(await card.locator('[data-suggested-sizes]').textContent(), /^sizes="auto,/);
  assert.match(await card.locator('[data-astro-example]').textContent(), /deriveWidthsFromSizes\(fallbackSizes\)/);
  await page.getByRole('group', { name: 'Card auto fallback' }).getByLabel('Valid', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Attribute matches' }).waitFor();
  await page.getByRole('group', { name: 'Card auto fallback' }).getByLabel('Invalid').check();
  await card.locator('[data-image-status]').filter({ hasText: 'Warning: Drift detected' }).waitFor();
  assert.match(await card.locator('[data-audit-note]').textContent(), /fallback specifies.*Browsers that use auto/);
  await page.getByLabel('Require auto fallback').uncheck();
  await card.locator('[data-image-status]').filter({ hasText: 'Warning: Drift detected' }).waitFor();
  await page.getByRole('radio', { name: '1x / 2x / 3x' }).check();
  await page.waitForFunction(() => document.querySelector('.image-result[data-selector=".card-image"] [data-astro-example]')?.textContent?.includes('densities: [1, 2, 3]'));
  const widths = JSON.parse(await card.locator('[data-suggested-widths]').textContent());
  assert.equal(Math.max(...widths), 1728);
  assert.match(await page.locator('#layout-html').textContent(), /sizes="auto, 100vw"/);
});

test('updates units and detects missing srcsets when enabled', async (t) => {
  const page = await openPlayground(t, 1280);
  const logo = page.locator('.image-result[data-selector=".example-logo"]');
  assert.equal(await logo.locator('[data-image-status]').textContent(), 'Notice: srcset missing');
  assert.equal(await logo.locator('[data-image-status]').getAttribute('data-tone'), 'notice');
  assert.match(await logo.locator('[data-audit-note]').textContent(), /No srcset found/);
  assert.match(await logo.locator('.astro-example').textContent(), /SVG logo/);
  assert.equal(await logo.locator('[data-astro-example]').count(), 0);
  await page.getByRole('radio', { name: 'rem', exact: true }).check();
  assert.equal(await page.locator('#result-content').evaluate((el) => el.hidden), false);
  await page.waitForFunction(() => document.querySelector('[data-suggested-sizes]')?.textContent?.includes('rem'));
  await page.getByLabel('Flag missing srcset').check();
  await page.getByRole('status').filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await page.locator('.image-result[data-selector=".example-logo"] [data-image-status]').textContent(), 'Warning: srcset missing');
  assert.equal(await logo.locator('[data-image-status]').getAttribute('data-tone'), 'warn');
  assert.equal(await page.frameLocator('#preview-frame-host iframe').locator('.example-logo').getAttribute('srcset'), null);
  assert.match(await page.locator('#layout-html').textContent(), /class="example-logo"/);
  await page.getByRole('button', { name: 'Reset settings' }).click();
  await page.getByRole('status').filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.ok(await page.frameLocator('#preview-frame-host iframe').locator('.image').getAttribute('srcset'));
});

test('measures the image on both sides of its maximum-width breakpoint', async (t) => {
  const page = await openPlayground(t, 390);
  const viewport = page.getByRole('spinbutton', { name: 'Viewport width in pixels' });
  const image = page.frameLocator('#preview-frame-host iframe').locator('.image');
  await viewport.fill('1023');
  assert.equal(await image.evaluate((element) => element.getBoundingClientRect().width), 959);
  await viewport.fill('1024');
  assert.equal(await image.evaluate((element) => element.getBoundingClientRect().width), 960);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth === window.innerWidth),
    true,
  );
});

test('switches between auto, valid and mismatched sizes with real image variants', async (t) => {
  const page = await openPlayground(t, 1280);
  const sizes = page.getByRole('group', { name: 'Hero sizes attribute' });
  const cardSizes = page.getByRole('group', { name: 'Card sizes attribute' });
  const status = page.getByRole('status');
  const heroResult = page.locator('.image-result[data-selector=".image"]');
  const cardResult = page.locator('.image-result[data-selector=".card-image"]');
  assert.equal(await page.locator('.image-result').count(), 3);
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-max-width]').textContent(), '576CSS px');
  assert.match(await cardResult.locator('[data-suggested-sizes]').textContent(), /min-width: 640px/);
  for (const [result, imageName, loading] of [[heroResult, 'heroImage', 'eager'], [cardResult, 'cardImage', 'lazy']]) {
    const example = await result.locator('[data-astro-example]').textContent();
    assert.ok(example.includes(loading === 'eager' ? "import { getImage, Image } from 'astro:assets';" : "import { Image } from 'astro:assets';"));
    assert.match(example, /from 'sizes-scanner'/);
    assert.ok(example.includes(`src={${imageName}}`));
    assert.ok(example.includes(`loading="${loading}"`));
    assert.ok(example.includes('sizes={sizes}'));
    assert.ok(example.includes('widths={widths}'));
    assert.equal(example.includes('width={maxWidth}'), loading === 'eager');
    assert.equal(example.includes('width: maxWidth,'), loading === 'eager');
    assert.equal(example.includes("format: 'avif'"), loading === 'eager');
    assert.equal(example.includes('quality: 25'), loading === 'eager');
    assert.equal(example.includes('url("${placeholder.src}")'), loading === 'eager');
    assert.equal(example.includes('<link rel="preload"'), loading === 'eager');
    assert.equal(example.includes('Preload the AVIF placeholder used as the hero background.'), loading === 'eager');
    assert.ok(example.includes('Surrounding layout and styles omitted.'));
    assert.equal(example.includes('The placeholder can become the LCP image instead of a srcset candidate.'), loading === 'eager');
    if (loading === 'eager') {
      assert.match(example, /<head>[\s\S]*<link rel="preload"[\s\S]*<\/head>/);
      assert.match(await result.locator('[data-astro-help]').textContent(), /placeholder may be reported as the LCP image/);
    }
    if (loading === 'lazy') {
      assert.doesNotMatch(example, /maxWidth|placeholder|deriveMaxWidthFromSizes|getImage/);
    }
    const sizesLiteral = example.match(/^const sizes = (.+);$/m)?.[1];
    assert.ok(sizesLiteral);
    const sizesValue = JSON.parse(sizesLiteral);
    const widths = JSON.parse(await result.locator('[data-suggested-widths]').textContent());
    assert.deepEqual(deriveWidthsFromSizes(sizesValue), widths);
    assert.equal(deriveMaxWidthFromSizes(sizesValue), Number.parseFloat(await result.locator('[data-max-width]').textContent()));
  }
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const heroExample = await heroResult.locator('[data-astro-example]').textContent();
  await heroResult.getByRole('button', { name: 'Copy Hero image Astro example' }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), heroExample);
  const frame = page.frameLocator('#preview-frame-host iframe');
  assert.equal(await sizes.getByLabel('Auto', { exact: true }).isDisabled(), false);
  assert.equal(await frame.locator('.image').getAttribute('loading'), 'eager');
  assert.match(await frame.locator('.image').evaluate((image) => getComputedStyle(image).backgroundImage), /alpine-ridge-placeholder-960\.avif/);
  assert.equal(await frame.locator('.image').evaluate((image) => getComputedStyle(image).backgroundColor), 'rgb(82, 98, 94)');
  assert.equal(await frame.locator('link[rel="preload"][as="image"]').getAttribute('href'), '/images/alpine-ridge-placeholder-960.avif');
  const placeholder = await page.evaluate(async () => {
    const bitmap = await createImageBitmap(await (await fetch('/images/alpine-ridge-placeholder-960.avif')).blob());
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return size;
  });
  assert.deepEqual(placeholder, { width: 960, height: 437 });
  assert.ok(Number.parseFloat(await cardResult.locator('[data-drift]').textContent()) <= 1);
  assert.match(await page.locator('#layout-html').textContent(), /loading="eager"/);
  await sizes.getByLabel('Auto', { exact: true }).check();
  assert.equal(await frame.locator('.image').getAttribute('sizes'), 'auto');
  assert.equal(await page.locator('#sizes-value').textContent(), 'sizes="auto"');
  await status.filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Warning: Invalid attribute');
  assert.match(await heroResult.locator('[data-audit-note]').textContent(), /requires loading="lazy"/);
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  await sizes.getByLabel('Invalid', { exact: true }).check();
  assert.equal(await frame.locator('.image').getAttribute('sizes'), '100vw');
  assert.equal(await page.locator('#sizes-value').textContent(), 'sizes="100vw"');
  await status.filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Warning: Drift detected');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await heroResult.locator('[data-drift]').textContent(), '960px');
  await sizes.getByLabel('Valid', { exact: true }).check();
  assert.match(await page.locator('#sizes-value').textContent(), /min-width: 1024px/);
  await status.filter({ hasText: '3 images detected' }).waitFor();
  assert.equal(await heroResult.locator('[data-drift]').textContent(), '0px');
  await cardSizes.getByLabel('Auto', { exact: true }).check();
  assert.equal(await frame.locator('.card-image').getAttribute('sizes'), 'auto');
  assert.equal(await frame.locator('.image').getAttribute('sizes'), '(min-width: 1024px) 960px,\ncalc(100vw - 64px)');
  assert.equal(await page.locator('#card-sizes-value').textContent(), 'sizes="auto"');
  await status.filter({ hasText: '3 images detected' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Automatic image width');
  await cardSizes.getByLabel('Invalid', { exact: true }).check();
  await status.filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Warning: Drift detected');
  await sizes.getByLabel('Invalid', { exact: true }).check();
  await status.filter({ hasText: '3 images detected · 2 with issues' }).waitFor();
  const srcset = await frame.locator('.image').getAttribute('srcset');
  assert.match(srcset, /\/images\/alpine-ridge-400\.webp 400w/);
  const variants = await page.evaluate(async (srcset) => {
    const entries = srcset.split(',').map((entry) => entry.trim().split(/\s+/));
    return Promise.all(entries.map(async ([url, descriptor]) => {
      const bitmap = await createImageBitmap(await (await fetch(url)).blob());
      const result = { actual: bitmap.width, declared: Number.parseInt(descriptor, 10) };
      bitmap.close();
      return result;
    }));
  }, srcset);
  assert.deepEqual(variants.map(({ actual }) => actual), [400, 800, 1200, 1600]);
  assert.ok(variants.every(({ actual, declared }) => actual === declared));
  for (const width of [400, 800, 1200, 1600]) {
    const name = `alpine-ridge-${width}.webp`;
    const source = await readFile(new URL(`../public/images/${name}`, import.meta.url));
    const built = await readFile(new URL(`../dist/images/${name}`, import.meta.url));
    assert.deepEqual(built, source);
  }
  await page.getByRole('button', { name: 'Reset settings' }).click();
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  assert.equal(await heroResult.locator('[data-max-width]').textContent(), '960CSS px');
  assert.equal(await cardSizes.getByLabel('Valid', { exact: true }).isChecked(), true);
  await page.evaluate(() => {
    for (const selector of [
      '[name="sizes-mode"][value="invalid"]',
      '[name="card-sizes-mode"][value="invalid"]',
      '[name="sizes-mode"][value="valid"]',
      '[name="card-sizes-mode"][value="valid"]',
    ]) document.querySelector(selector).click();
  });
  await status.filter({ hasText: '3 images detected' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');
});

test('shows the complete example with hero, story and cards across viewports', async (t) => {
  const page = await openPlayground(t, 390);
  const viewport = page.getByRole('spinbutton', { name: 'Viewport width in pixels' });
  const frame = page.frameLocator('#preview-frame-host iframe');
  assert.equal(await frame.locator('.image').count(), 1);
  assert.equal(await frame.locator('.card:first-child .card-image').count(), 1);
  assert.equal(await frame.locator('.card:nth-child(n+2) img').count(), 0);
  const cardSizes = await frame.locator('.card-image').getAttribute('sizes');
  const cardSrcset = await frame.locator('.card-image').getAttribute('srcset');
  assert.match(cardSizes, /min-width: 1024px/);
  assert.match(cardSrcset, /alpine-trail-1200\.webp 1200w/);
  assert.match(await page.locator('#layout-html').textContent(), /class="card-image"/);
  assert.equal(await frame.locator('.story p').count(), 1);
  assert.equal(await frame.locator('.card').count(), 3);
  const html = await page.locator('#layout-html').textContent();
  assert.match(html, /class="story"/);
  assert.match(html, /class="cards"/);
  for (const width of [390, 640, 1024, 1280]) {
    await viewport.fill(String(width));
    const heights = await frame.locator('.card').evaluateAll((cards) =>
      cards.map((card) => card.getBoundingClientRect().height),
    );
    assert.ok(heights.every((height) => Math.abs(height - heights[0]) < 0.1));
    const bounds = await page.locator('#preview-frame-host iframe').evaluate((iframe) => {
      const frameRect = iframe.getBoundingClientRect();
      const hostRect = iframe.parentElement.getBoundingClientRect();
      const body = iframe.contentDocument.body.getBoundingClientRect();
      return { frameHeight: frameRect.height, hostHeight: hostRect.height, bodyHeight: body.height, viewportHeight: iframe.contentWindow.innerHeight };
    });
    assert.ok(bounds.viewportHeight >= bounds.bodyHeight);
    assert.ok(bounds.hostHeight + 1 >= bounds.frameHeight);
  }
});

test('passes non-default browser rootFontSize into generated rem Astro snippets', async (t) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  t.after(() => page.close());
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 20, fixed: 20 } });
  await page.goto(`http://127.0.0.1:${server.port}`);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  await page.getByRole('radio', { name: 'rem', exact: true }).check();
  await page.waitForFunction(() =>
    document.querySelector('.image-result[data-selector=".image"] [data-astro-example]')?.textContent?.includes('rootFontSize: 20'),
  );
  const heroExample = await page.locator('.image-result[data-selector=".image"] [data-astro-example]').textContent();
  assert.match(heroExample, /deriveWidthsFromSizes\(sizes, \{ rootFontSize: 20 \}\)/);
  assert.match(heroExample, /deriveMaxWidthFromSizes\(sizes, \{ rootFontSize: 20 \}\)/);
});
