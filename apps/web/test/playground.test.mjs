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
  await page.goto(`http://127.0.0.1:${server.port}/playground/`);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  return page;
}

test('allows DevTools observers in both frames while blocking scripts in the markup', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  const debugMessages = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
    else if (message.type() === 'debug') debugMessages.push(message.text());
  });
  // Reproduce DevTools / extension callbacks in both visible and hidden srcdoc frames.
  await page.addInitScript(() => {
    if (window !== window.top) {
      new PerformanceObserver(() => console.debug('Frame painted')).observe({ type: 'paint' });
      new PerformanceObserver(() => console.debug('Frame navigation')).observe({
        type: 'navigation',
        buffered: true,
      });
      window.addEventListener('DOMContentLoaded', () => console.debug('Frame DOMContentLoaded'));
      window.addEventListener('load', () => console.debug('Frame loaded'));
    }
  });
  const paint = page.waitForEvent('console', (message) => message.text() === 'Frame painted');
  await page.goto(`http://127.0.0.1:${server.port}/playground/`);
  await paint;
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();

  assert.deepEqual(errors, []);
  assert.ok(debugMessages.filter((text) => text === 'Frame loaded').length >= 2);
  assert.ok(debugMessages.filter((text) => text === 'Frame navigation').length >= 2);

  for (const selector of ['#preview-frame-host iframe', '#measurement-host iframe']) {
    assert.equal(await page.locator(selector).getAttribute('sandbox'), null);
    const executed = await page.frameLocator(selector).locator('body').evaluate((body) => {
      const script = document.createElement('script');
      script.textContent = 'document.currentScript.dataset.executed = "yes"';
      body.append(script);
      return script.hasAttribute('data-executed');
    });
    assert.equal(executed, false);
  }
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
  await page.goto(`http://127.0.0.1:${server.port}/playground/`);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  const preview = page.frameLocator('#preview-frame-host iframe');
  await preview.locator('img').evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
  const measurement = page.frameLocator('#measurement-host iframe');
  assert.equal(await measurement.locator('img[srcset], source[srcset], link[rel="preload"]').count(), 0);
  assert.equal(await measurement.locator('.image').evaluate((image) => getComputedStyle(image).backgroundImage), 'none');

  const iframe = await page.locator('#preview-frame-host iframe').elementHandle();
  const previewFrame = await iframe.contentFrame();
  assert.ok(requests.every((request) => request.frame() === previewFrame));
  const files = requests.map((request) => new URL(request.url()).pathname);
  assert.deepEqual(files.sort(), [
    '/images/alpine-pixel-logo.png',
    '/images/alpine-ridge-1600.webp',
    '/images/alpine-ridge-placeholder-960.avif',
    '/images/alpine-trail-800.avif',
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
  await card.locator('[data-image-status]').filter({ hasText: 'Error: Attribute missing' }).waitFor();
  assert.match(await card.locator('[data-audit-note]').textContent(), /no fallback/i);
  assert.match(await card.locator('[data-suggested-sizes]').textContent(), /^sizes="auto,/);
  assert.match(await card.locator('[data-astro-example]').textContent(), /deriveWidthsFromSizes\(fallbackSizes\)/);
  await page.getByRole('group', { name: 'Card auto fallback' }).getByLabel('Valid', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Attribute matches' }).waitFor();
  await page.getByRole('group', { name: 'Card auto fallback' }).getByLabel('Drift', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Error: Drift detected' }).waitFor();
  assert.match(await card.locator('[data-audit-note]').textContent(), /fallback specifies.*Browsers that use auto/);
  await page.getByLabel('Require auto fallback').uncheck();
  await card.locator('[data-image-status]').filter({ hasText: 'Error: Drift detected' }).waitFor();
  await page.getByRole('group', { name: 'Card auto fallback' }).getByLabel('Invalid', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Error: Invalid attribute' }).waitFor();
  await page.getByRole('group', { name: 'Card auto fallback' }).getByLabel('Drift', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Error: Drift detected' }).waitFor();
  await page.getByRole('radio', { name: '1x / 2x / 3x' }).check();
  await page.waitForFunction(() => document.querySelector('.image-result[data-selector=".card-image"] [data-astro-example]')?.textContent?.includes('densities: [1, 2, 3]'));
  const widths = JSON.parse(await card.locator('[data-suggested-widths]').textContent());
  assert.equal(Math.max(...widths), 1728);
  assert.match(await page.locator('#layout-html').textContent(), /sizes="auto, 100vw"/);
});

test('updates units, detects missing srcsets, and supports 1x/2x density-only logo srcset', async (t) => {
  const page = await openPlayground(t, 1280);
  const logo = page.locator('.image-result[data-selector=".example-logo"]');
  assert.equal(await logo.locator('[data-image-status]').textContent(), 'Warning: srcset missing');
  assert.equal(await logo.locator('[data-image-status]').getAttribute('data-tone'), 'warn');
  assert.match(await logo.locator('[data-audit-note]').textContent(), /No srcset found/);
  assert.match(await logo.locator('.astro-example').textContent(), /SVG logo/);
  assert.equal(await logo.locator('[data-astro-example]').count(), 0);
  await page.getByRole('radio', { name: 'rem', exact: true }).check();
  assert.equal(await page.locator('#result-content').evaluate((el) => el.hidden), false);
  await page.waitForFunction(() => document.querySelector('[data-suggested-sizes]')?.textContent?.includes('rem'));
  await page.getByLabel('Flag missing srcset').check();
  await page.getByRole('status').filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await logo.locator('[data-image-status]').textContent(), 'Error: srcset missing');
  assert.equal(await logo.locator('[data-image-status]').getAttribute('data-tone'), 'error');
  assert.equal(await page.frameLocator('#preview-frame-host iframe').locator('.example-logo').getAttribute('srcset'), null);
  assert.match(await page.locator('#layout-html').textContent(), /class="example-logo"/);

  await page.getByRole('group', { name: 'Logo srcset attribute' }).getByLabel('1x / 2x', { exact: true }).check();
  await page.getByRole('status').filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await logo.locator('[data-image-status]').textContent(), 'Suggestion ready');
  assert.equal(await logo.locator('[data-image-status]').getAttribute('data-tone'), 'good');
  assert.match(await logo.locator('.astro-example').textContent(), /1x \/ 2x density descriptors/);
  assert.match(
    await page.frameLocator('#preview-frame-host iframe').locator('.example-logo').getAttribute('srcset'),
    /alpine-pixel-logo-28\.png 1x, .*alpine-pixel-logo-56\.png 2x/,
  );

  await page.getByRole('button', { name: 'Reset settings' }).click();
  await page.getByRole('status').filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await logo.locator('[data-image-status]').textContent(), 'Warning: srcset missing');
  assert.ok(await page.frameLocator('#preview-frame-host iframe').locator('.image').getAttribute('srcset'));
});

test('audits picture source format order, pictureFormatOrder flag, and mismatched source sizes', async (t) => {
  const page = await openPlayground(t, 1280);
  const card = page.locator('.image-result[data-selector=".card-image"]');
  const pictureGroup = page.getByRole('group', { name: 'Card <picture> sources' });
  const formatOrderInput = page.getByLabel('Preferred MIME order');
  const checkFormatOrder = page.getByLabel('Check <picture> format order');

  assert.equal(await card.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.match(await page.locator('#layout-html').textContent(), /<picture>[\s\S]*type="image\/avif"[\s\S]*type="image\/webp"/);

  await pictureGroup.getByLabel('WebP, AVIF', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Warning' }).waitFor();
  assert.equal(await card.locator('[data-image-status]').getAttribute('data-tone'), 'warn');
  assert.match(
    await card.locator('[data-audit-note]').textContent(),
    /differ from the preferred format order: image\/heic, image\/avif, image\/webp/,
  );

  await formatOrderInput.fill('image/webp, image/avif');
  await card.locator('[data-image-status]').filter({ hasText: 'Attribute matches' }).waitFor();

  await formatOrderInput.fill('not-a-mime');
  await formatOrderInput.blur();
  await page.locator('#picture-format-order-error').filter({ hasText: /MIME types/ }).waitFor();
  assert.equal(await formatOrderInput.getAttribute('aria-invalid'), 'true');

  await formatOrderInput.fill('image/heic, image/avif, image/webp');
  await card.locator('[data-image-status]').filter({ hasText: 'Warning' }).waitFor();
  assert.equal(await formatOrderInput.getAttribute('aria-invalid'), null);

  await checkFormatOrder.uncheck();
  assert.equal(await formatOrderInput.isDisabled(), true);
  await card.locator('[data-image-status]').filter({ hasText: 'Attribute matches' }).waitFor();

  await checkFormatOrder.check();
  await pictureGroup.getByLabel('Mismatched sizes', { exact: true }).check();
  await card.locator('[data-image-status]').filter({ hasText: 'Warning' }).waitFor();
  assert.match(await card.locator('[data-audit-note]').textContent(), /have different sizes values/);
});

test('measures content-box image widths without padding or border', async (t) => {
  const page = await openPlayground(t, 1280);
  const hero = page.locator('.image-result[data-selector=".image"]');
  assert.equal(await hero.locator('[data-max-width]').textContent(), '960CSS px');

  await page.frameLocator('#measurement-host iframe').locator('.image').evaluate((img) => {
    img.style.paddingInline = '20px';
    img.style.borderInline = '4px solid transparent';
  });
  await page.getByRole('radio', { name: '1x', exact: true }).check();
  await hero.locator('[data-max-width]').filter({ hasText: '912CSS px' }).waitFor();
});

test('supports tolerance, viewport range, selector, rootFontSize, and extraViewports scan parameters', async (t) => {
  const page = await openPlayground(t, 1280);
  const status = page.getByRole('status');
  const hero = page.locator('.image-result[data-selector=".image"]');
  const card = page.locator('.image-result[data-selector=".card-image"]');

  await page.locator('#scan-params summary').click();
  const initialViewports = Number.parseInt(await hero.locator('[data-viewport-count]').textContent(), 10);

  // Tolerance allows larger drift during audit while keeping suggested sizes accurate
  await page.getByRole('group', { name: 'Hero sizes attribute' }).getByLabel('Drift', { exact: true }).check();
  await hero.locator('[data-image-status]').filter({ hasText: 'Error: Drift detected' }).waitFor();
  await page.getByLabel('Audit tolerance').fill('1000');
  await hero.locator('[data-image-status]').filter({ hasText: 'Attribute matches' }).waitFor();
  assert.equal(await hero.locator('[data-drift]').textContent(), '960px');
  assert.match(await hero.locator('[data-suggested-sizes]').textContent(), /960px/);
  await page.getByLabel('Audit tolerance').fill('1');
  await page.getByRole('group', { name: 'Hero sizes attribute' }).getByLabel('Valid', { exact: true }).check();
  await hero.locator('[data-image-status]').filter({ hasText: 'Attribute matches' }).waitFor();

  // Selector excludes header logo when set to main img
  await page.getByLabel('Flag missing srcset').check();
  await status.filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  await page.getByRole('button', { name: 'main img', exact: true }).click();
  await status.filter({ hasText: '2 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await page.locator('.image-result').count(), 2);

  // Non-matching selector reports empty state cleanly
  await page.getByLabel('Image selector').fill('.does-not-exist');
  await status.filter({ hasText: 'No matching images' }).waitFor();
  await page.getByRole('button', { name: 'img', exact: true }).click();
  await status.filter({ hasText: '3 images detected' }).waitFor();

  // Viewport range bounds measured ranges and generated helper options
  await page.getByLabel('Min', { exact: true }).fill('1024');
  await page.getByLabel('Max', { exact: true }).fill('1440');
  await hero.locator('[data-suggested-sizes]').filter({ hasText: /^sizes="960px"$/ }).waitFor();
  assert.equal(await card.locator('[data-suggested-sizes]').textContent(), 'sizes="304px"');
  const heroSnippet = await hero.locator('[data-astro-example]').textContent();
  assert.match(heroSnippet, /deriveWidthsFromSizes\(sizes, \{ minViewport: 1024, maxViewport: 1440 \}\)/);
  assert.match(heroSnippet, /deriveMaxWidthFromSizes\(sizes, \{ maxViewport: 1440 \}\)/);

  // Manual rootFontSize override updates rem calculations and snippets
  await page.getByLabel('Root font size').fill('20');
  await page.getByRole('radio', { name: 'rem', exact: true }).check();
  await hero.locator('[data-suggested-sizes]').filter({ hasText: '48rem' }).waitFor();
  assert.match(await hero.locator('[data-astro-example]').textContent(), /rootFontSize: 20/);

  // Extra viewports validate against the active viewport range and are included in the scan sweep
  await page.getByLabel('Min', { exact: true }).fill('320');
  await page.getByLabel('Max', { exact: true }).fill('1920');
  await page.getByLabel('Root font size').fill('16');
  await page.getByRole('radio', { name: 'px', exact: true }).check();
  await page.getByLabel('Flag missing srcset').uncheck();
  await hero.locator('[data-viewport-count]').filter({ hasText: String(initialViewports) }).waitFor();

  const extraInput = page.getByLabel('Extra viewports');
  const extraError = page.locator('#extra-viewports-error');
  await extraInput.fill('2048');
  await extraInput.blur();
  assert.equal(await extraInput.getAttribute('aria-invalid'), 'true');
  assert.equal(
    await extraError.textContent(),
    'Enter comma-separated whole pixel widths within the viewport range (320–1920 px).',
  );

  // Widening the viewport range resolves the extra-viewport error; narrowing re-flags it
  await page.getByLabel('Max', { exact: true }).fill('2560');
  await page.getByLabel('Max', { exact: true }).blur();
  assert.equal(await extraInput.getAttribute('aria-invalid'), null);
  assert.equal(await extraError.isHidden(), true);

  await page.getByLabel('Max', { exact: true }).fill('1920');
  await page.getByLabel('Max', { exact: true }).blur();
  assert.equal(await extraInput.getAttribute('aria-invalid'), 'true');
  assert.equal(
    await extraError.textContent(),
    'Enter comma-separated whole pixel widths within the viewport range (320–1920 px).',
  );

  await extraInput.fill('1111, 1333');
  assert.equal(await extraInput.getAttribute('aria-invalid'), null);
  assert.equal(await extraError.isHidden(), true);
  await hero.locator('[data-viewport-count]').filter({ hasText: String(initialViewports + 2) }).waitFor();
  assert.equal(await page.locator('#scan-params-badge').textContent(), '1 custom');

  await page.getByRole('button', { name: 'Reset settings' }).click();
  await status.filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await page.locator('#scan-params-badge').isHidden(), true);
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

test('switches between auto, valid, drift, unreachable, invalid, and missing sizes presets', async (t) => {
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
    assert.ok(example.includes(loading === 'eager' ? "import { getImage, Image } from 'astro:assets';" : "import { Picture } from 'astro:assets';"));
    assert.match(example, /from 'sizes-scanner'/);
    assert.ok(example.includes(`src={${imageName}}`));
    assert.ok(example.includes(`loading="${loading}"`));
    assert.ok(example.includes('sizes={sizes}'));
    assert.ok(example.includes('widths={widths}'));
    assert.equal(example.includes("formats={['avif', 'webp']}"), loading === 'lazy');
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
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Error: Invalid attribute');
  assert.match(await heroResult.locator('[data-audit-note]').textContent(), /requires loading="lazy"/);
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');

  await sizes.getByLabel('Drift', { exact: true }).check();
  assert.equal(await frame.locator('.image').getAttribute('sizes'), '100vw');
  assert.equal(await page.locator('#sizes-value').textContent(), 'sizes="100vw"');
  await status.filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Error: Drift detected');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await heroResult.locator('[data-drift]').textContent(), '960px');

  await sizes.getByLabel('Unreachable', { exact: true }).check();
  await heroResult.locator('[data-image-status]').filter({ hasText: 'Error: Unreachable rule' }).waitFor();
  assert.equal(await page.locator('#sizes').getAttribute('aria-invalid'), 'true');
  assert.match(await heroResult.locator('[data-audit-note]').textContent(), /\(min-width: 1024px\) 960px/);

  await sizes.getByLabel('Missing', { exact: true }).check();
  assert.equal(await frame.locator('.image').getAttribute('sizes'), null);
  assert.equal(await page.locator('#sizes-value').textContent(), '<!-- sizes attribute omitted -->');
  await heroResult.locator('[data-image-status]').filter({ hasText: 'Error: Attribute missing' }).waitFor();

  await sizes.getByLabel('Valid', { exact: true }).check();
  assert.match(await page.locator('#sizes-value').textContent(), /min-width: 1024px/);
  await status.filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-drift]').textContent(), '0px');

  await cardSizes.getByLabel('Auto', { exact: true }).check();
  assert.equal(await frame.locator('.card-image').getAttribute('sizes'), 'auto');
  assert.equal(await frame.locator('.image').getAttribute('sizes'), '(min-width: 1024px) 960px,\ncalc(100vw - 64px)');
  assert.equal(await page.locator('#card-sizes-value').textContent(), 'sizes="auto"');
  await status.filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Automatic image width');

  await cardSizes.getByLabel('Unreachable', { exact: true }).check();
  await cardResult.locator('[data-image-status]').filter({ hasText: 'Error: Unreachable rule' }).waitFor();
  assert.match(await cardResult.locator('[data-audit-note]').textContent(), /\(min-width: 1024px\) 304px/);

  await cardSizes.getByLabel('Invalid', { exact: true }).check();
  await cardResult.locator('[data-image-status]').filter({ hasText: 'Error: Invalid attribute' }).waitFor();
  assert.match(await cardResult.locator('[data-audit-note]').textContent(), /media type|screen/i);

  await cardSizes.getByLabel('Missing', { exact: true }).check();
  await cardResult.locator('[data-image-status]').filter({ hasText: 'Error: Attribute missing' }).waitFor();

  await cardSizes.getByLabel('Drift', { exact: true }).check();
  await status.filter({ hasText: '3 images detected · 1 with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Error: Drift detected');

  await sizes.getByLabel('Drift', { exact: true }).check();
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
  await page.getByRole('status').filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-max-width]').textContent(), '960CSS px');
  assert.equal(await cardSizes.getByLabel('Valid', { exact: true }).isChecked(), true);
  await page.evaluate(() => {
    for (const selector of [
      '[name="sizes-mode"][value="drift"]',
      '[name="card-sizes-mode"][value="drift"]',
      '[name="sizes-mode"][value="valid"]',
      '[name="card-sizes-mode"][value="valid"]',
    ]) document.querySelector(selector).click();
  });
  await status.filter({ hasText: '3 images detected', hasNotText: 'with issues' }).waitFor();
  assert.equal(await heroResult.locator('[data-image-status]').textContent(), 'Attribute matches');
  assert.equal(await cardResult.locator('[data-image-status]').textContent(), 'Attribute matches');
});

test('shows the complete example with hero, story and cards across viewports', async (t) => {
  const page = await openPlayground(t, 390);
  const viewport = page.getByRole('spinbutton', { name: 'Viewport width in pixels' });
  const frame = page.frameLocator('#preview-frame-host iframe');
  assert.equal(await frame.locator('.image').count(), 1);
  assert.equal(await frame.locator('.card:first-child picture .card-image').count(), 1);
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
  await page.goto(`http://127.0.0.1:${server.port}/playground/`);
  await page.getByRole('status').filter({ hasText: '3 images detected' }).waitFor();
  await page.getByRole('radio', { name: 'rem', exact: true }).check();
  await page.waitForFunction(() =>
    document.querySelector('.image-result[data-selector=".image"] [data-astro-example]')?.textContent?.includes('rootFontSize: 20'),
  );
  const heroExample = await page.locator('.image-result[data-selector=".image"] [data-astro-example]').textContent();
  assert.match(heroExample, /deriveWidthsFromSizes\(sizes, \{ rootFontSize: 20 \}\)/);
  assert.match(heroExample, /deriveMaxWidthFromSizes\(sizes, \{ rootFontSize: 20 \}\)/);
});

test('places results directly below preview next to a sticky settings sidebar and moves HTML/CSS into preview tabs', async (t) => {
  const page = await openPlayground(t, 1280);

  // Desktop 2-column layout: Results directly below Preview, sticky Settings on the right
  const desktopGeometry = await page.evaluate(() => {
    const preview = document.querySelector('.preview-panel').getBoundingClientRect();
    const results = document.querySelector('#results').getBoundingClientRect();
    const config = document.querySelector('.config-panel');
    const configRect = config.getBoundingClientRect();
    return {
      previewBottom: preview.bottom,
      previewLeft: preview.left,
      resultsTop: results.top,
      resultsLeft: results.left,
      configLeft: configRect.left,
      configPosition: getComputedStyle(config).position,
    };
  });
  assert.ok(Math.abs(desktopGeometry.previewLeft - desktopGeometry.resultsLeft) < 2);
  assert.ok(desktopGeometry.resultsTop - desktopGeometry.previewBottom >= 0);
  assert.ok(desktopGeometry.resultsTop - desktopGeometry.previewBottom < 40);
  assert.ok(desktopGeometry.configLeft > desktopGeometry.resultsLeft + 400);
  assert.equal(desktopGeometry.configPosition, 'sticky');

  // Sticky sidebar remains pinned in viewport while scrolling down through results
  await page.evaluate(() => window.scrollTo(0, 900));
  const stickyTop = await page.locator('.config-panel').evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(stickyTop >= 0 && stickyTop <= 32);

  // Preview tabs: Layout | HTML | CSS with keyboard navigation and live HTML updates
  const layoutTab = page.getByRole('tab', { name: 'Layout' });
  const htmlTab = page.getByRole('tab', { name: 'HTML' });
  const cssTab = page.getByRole('tab', { name: 'CSS' });
  assert.equal(await layoutTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#preview-panel-html').getAttribute('hidden'), 'until-found');
  assert.equal(await page.locator('#preview-panel-css').getAttribute('hidden'), 'until-found');

  await htmlTab.click();
  assert.equal(await htmlTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#preview-panel-html').getAttribute('hidden'), null);
  assert.equal(await page.locator('#preview-panel-view').getAttribute('hidden'), 'until-found');
  assert.match(await page.locator('#layout-html').textContent(), /<main class="layout">/);

  await page.getByRole('group', { name: 'Hero sizes attribute' }).getByLabel('Drift', { exact: true }).check();
  await page.locator('#layout-html').filter({ hasText: 'sizes="100vw"' }).waitFor();

  await htmlTab.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  assert.equal(await cssTab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#preview-panel-css').getAttribute('hidden'), null);
  assert.match(await page.locator('#layout-css').textContent(), /\.cards\s*\{/);

  await layoutTab.click();
  assert.equal(await layoutTab.getAttribute('aria-selected'), 'true');
  const frameBox = await page.locator('#preview-frame-host').boundingBox();
  assert.ok(frameBox && frameBox.width > 300 && frameBox.height > 200);

  // Narrow desktop / tablet layout (768px): collapsed right sidebar rail opens settings as top-layer drawer
  const tablet = await openPlayground(t, 768);
  const tabletState = await tablet.evaluate(() => {
    const preview = document.querySelector('.preview-panel').getBoundingClientRect();
    const results = document.querySelector('#results').getBoundingClientRect();
    const rail = document.querySelector('.settings-rail');
    const railRect = rail.getBoundingClientRect();
    const drawer = document.querySelector('#settings-drawer');
    return {
      previewBottom: preview.bottom,
      resultsTop: results.top,
      railLeft: railRect.left,
      railWidth: railRect.width,
      railPosition: getComputedStyle(rail).position,
      drawerRole: drawer.getAttribute('role'),
      drawerOpen: drawer.matches(':popover-open'),
      noHorizontalOverflow: document.documentElement.scrollWidth === window.innerWidth,
    };
  });
  assert.ok(tabletState.resultsTop >= tabletState.previewBottom);
  assert.ok(tabletState.resultsTop - tabletState.previewBottom < 40);
  assert.ok(tabletState.railLeft > 650 && tabletState.railWidth < 70);
  assert.equal(tabletState.railPosition, 'sticky');
  assert.equal(tabletState.drawerRole, 'dialog');
  assert.equal(tabletState.drawerOpen, false);
  assert.equal(tabletState.noHorizontalOverflow, true);

  const tabletToggle = tablet.getByRole('button', { name: 'Settings', exact: true });
  await tabletToggle.click();
  await tablet.waitForFunction(() => document.querySelector('#settings-drawer')?.matches(':popover-open'));
  assert.equal(await tabletToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await tablet.locator('#settings-drawer').getAttribute('aria-modal'), 'true');
  assert.equal(await tablet.locator('.workspace-main').evaluate((el) => el.inert), true);

  // Controls inside open drawer work and update results live
  await tablet.getByRole('radio', { name: 'rem', exact: true }).check();
  await tablet.locator('[data-suggested-sizes]').filter({ hasText: 'rem' }).first().waitFor();

  // Close button dismisses drawer, restores inertness and focus
  await tablet.getByRole('button', { name: 'Close settings' }).click();
  await tablet.waitForFunction(() => !document.querySelector('#settings-drawer')?.matches(':popover-open'));
  assert.equal(await tabletToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await tablet.locator('.workspace-main').evaluate((el) => el.inert), false);
  assert.equal(await tablet.evaluate(() => document.activeElement?.id), 'settings-toggle');

  // Re-open and widen back to desktop: drawer closes cleanly and returns to always-visible sticky sidebar
  await tabletToggle.click();
  await tablet.waitForFunction(() => document.querySelector('#settings-drawer')?.matches(':popover-open'));
  await tablet.setViewportSize({ width: 1280, height: 900 });
  await tablet.waitForFunction(() => !document.querySelector('#settings-drawer')?.matches(':popover-open'));
  assert.equal(await tablet.locator('#settings-drawer').getAttribute('role'), null);
  assert.equal(await tablet.locator('.workspace-main').evaluate((el) => el.inert), false);
  assert.equal(await tablet.locator('#settings-drawer').evaluate((el) => getComputedStyle(el).position), 'sticky');

  // Mobile layout (390px): floating Settings button opens drawer, Escape closes it, no horizontal overflow
  const mobile = await openPlayground(t, 390);
  const mobileGeometry = await mobile.evaluate(() => {
    const preview = document.querySelector('.preview-panel').getBoundingClientRect();
    const results = document.querySelector('#results').getBoundingClientRect();
    const rail = document.querySelector('.settings-rail');
    return {
      previewBottom: preview.bottom,
      resultsTop: results.top,
      railPosition: getComputedStyle(rail).position,
      drawerOpen: document.querySelector('#settings-drawer').matches(':popover-open'),
      noHorizontalOverflow: document.documentElement.scrollWidth === window.innerWidth,
    };
  });
  assert.ok(mobileGeometry.resultsTop >= mobileGeometry.previewBottom);
  assert.ok(mobileGeometry.resultsTop - mobileGeometry.previewBottom < 40);
  assert.equal(mobileGeometry.railPosition, 'fixed');
  assert.equal(mobileGeometry.drawerOpen, false);
  assert.equal(mobileGeometry.noHorizontalOverflow, true);

  await mobile.getByRole('button', { name: 'Settings', exact: true }).click();
  await mobile.waitForFunction(() => document.querySelector('#settings-drawer')?.matches(':popover-open'));
  await mobile.keyboard.press('Escape');
  await mobile.waitForFunction(() => !document.querySelector('#settings-drawer')?.matches(':popover-open'));
  assert.equal(await mobile.locator('.workspace-main').evaluate((el) => el.inert), false);

  // Preview tabs and code views never overflow horizontally or vertically, down to 320px
  for (const width of [1280, 768, 390, 320]) {
    const narrow = await openPlayground(t, width);
    for (const tabName of ['Layout', 'HTML', 'CSS']) {
      const tab = narrow.getByRole('tab', { name: tabName });
      await tab.click();
      await tab.focus();
      const overflow = await narrow.evaluate(() => {
        const tabs = document.querySelector('.preview-tabs');
        const heading = document.querySelector('.preview-panel > .panel-heading');
        const activeCode = document.querySelector('#preview-panels [role="tabpanel"]:not([hidden]) .preview-code-block');
        return {
          tabsX: tabs.scrollWidth - tabs.clientWidth,
          tabsY: tabs.scrollHeight - tabs.clientHeight,
          headingX: heading.scrollWidth - heading.clientWidth,
          codeX: activeCode ? activeCode.scrollWidth - activeCode.clientWidth : 0,
          pageX: document.documentElement.scrollWidth - window.innerWidth,
        };
      });
      assert.equal(overflow.tabsX, 0, `preview tabs horizontal overflow at ${width}px (${tabName})`);
      assert.equal(overflow.tabsY, 0, `preview tabs vertical overflow at ${width}px (${tabName})`);
      assert.equal(overflow.headingX, 0, `preview heading overflow at ${width}px (${tabName})`);
      assert.equal(overflow.codeX, 0, `preview code horizontal overflow at ${width}px (${tabName})`);
      assert.equal(overflow.pageX, 0, `page horizontal overflow at ${width}px (${tabName})`);
    }
  }
});
