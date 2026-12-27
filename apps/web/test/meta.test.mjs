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

const routes = [
  {
    path: '/',
    expectedTitle: 'sizes-scanner · Audit HTML sizes & Derive srcset Widths',
    expectedOgType: 'website',
    noindex: false,
    jsonLdType: 'SoftwareApplication',
  },
  {
    path: '/playground/',
    expectedTitle: 'Scanner Playground · sizes-scanner',
    expectedOgType: 'website',
    noindex: false,
    jsonLdType: 'WebApplication',
  },
  {
    path: '/docs/',
    expectedTitle: 'CLI & API Documentation · sizes-scanner',
    expectedOgType: 'article',
    noindex: false,
    jsonLdType: 'TechArticle',
  },
  {
    path: '/privacy/',
    expectedTitle: 'Privacy Policy · sizes-scanner',
    expectedOgType: 'website',
    noindex: true,
    jsonLdType: null,
  },
  {
    path: '/legal-notice/',
    expectedTitle: 'Legal Notice · sizes-scanner',
    expectedOgType: 'website',
    noindex: true,
    jsonLdType: null,
  },
];

test('emits complete, consistent SEO, Open Graph, Twitter, robots, and JSON-LD metadata on every page', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());

  const seenTitles = new Set();
  const seenDescriptions = new Set();

  for (const route of routes) {
    await page.goto(`http://127.0.0.1:${server.port}${route.path}`);

    const meta = await page.evaluate(() => {
      const content = (selector) => document.querySelector(selector)?.getAttribute('content') ?? null;
      const href = (selector) => document.querySelector(selector)?.getAttribute('href') ?? null;
      const jsonLdScripts = [...document.querySelectorAll('script[type="application/ld+json"]')].map((el) =>
        el.textContent?.trim() ?? '',
      );
      return {
        lang: document.documentElement.getAttribute('lang'),
        charset: document.querySelector('meta[charset]')?.getAttribute('charset') ?? null,
        viewport: content('meta[name="viewport"]'),
        title: document.title,
        description: content('meta[name="description"]'),
        robots: content('meta[name="robots"]'),
        author: content('meta[name="author"]'),
        colorScheme: content('meta[name="color-scheme"]'),
        themeColor: content('meta[name="theme-color"]'),
        canonical: href('link[rel="canonical"]'),
        ogType: content('meta[property="og:type"]'),
        ogSiteName: content('meta[property="og:site_name"]'),
        ogLocale: content('meta[property="og:locale"]'),
        ogTitle: content('meta[property="og:title"]'),
        ogDescription: content('meta[property="og:description"]'),
        ogUrl: content('meta[property="og:url"]'),
        ogImage: content('meta[property="og:image"]'),
        ogImageType: content('meta[property="og:image:type"]'),
        ogImageWidth: content('meta[property="og:image:width"]'),
        ogImageHeight: content('meta[property="og:image:height"]'),
        ogImageAlt: content('meta[property="og:image:alt"]'),
        twitterCard: content('meta[name="twitter:card"]'),
        twitterTitle: content('meta[name="twitter:title"]'),
        twitterDescription: content('meta[name="twitter:description"]'),
        twitterImage: content('meta[name="twitter:image"]'),
        twitterImageAlt: content('meta[name="twitter:image:alt"]'),
        svgIcon: href('link[rel="icon"][type="image/svg+xml"]'),
        pngIcon: href('link[rel="icon"][type="image/png"][sizes="96x96"]'),
        appleTouchIcon: href('link[rel="apple-touch-icon"][sizes="180x180"]'),
        jsonLdScripts,
      };
    });

    assert.equal(meta.lang, 'en');
    assert.equal(meta.charset?.toUpperCase(), 'UTF-8');
    assert.equal(meta.viewport, 'width=device-width, initial-scale=1.0');
    assert.equal(meta.title, route.expectedTitle);
    assert.ok(meta.title.length >= 25 && meta.title.length <= 65, `title length out of range on ${route.path}: ${meta.title.length}`);
    assert.ok(meta.description && meta.description.length >= 100 && meta.description.length <= 160, `description length out of range on ${route.path}: ${meta.description?.length}`);
    assert.equal(meta.robots, route.noindex ? 'noindex, follow' : null);
    assert.equal(meta.author, 'Aaron Kessler');
    assert.equal(meta.colorScheme, 'dark');
    assert.equal(meta.themeColor, '#151818');

    const expectedCanonical = `https://jstask82.github.io${route.path}`;
    const expectedOgImage = 'https://jstask82.github.io/og-image.png';

    assert.equal(meta.canonical, expectedCanonical);
    assert.equal(meta.ogType, route.expectedOgType);
    assert.equal(meta.ogSiteName, 'sizes-scanner');
    assert.equal(meta.ogLocale, 'en_US');
    assert.equal(meta.ogTitle, meta.title);
    assert.equal(meta.ogDescription, meta.description);
    assert.equal(meta.ogUrl, expectedCanonical);
    assert.equal(meta.ogImage, expectedOgImage);
    assert.equal(meta.ogImageType, 'image/png');
    assert.equal(meta.ogImageWidth, '1200');
    assert.equal(meta.ogImageHeight, '630');
    assert.ok(meta.ogImageAlt && meta.ogImageAlt.length > 20);

    assert.equal(meta.twitterCard, 'summary_large_image');
    assert.equal(meta.twitterTitle, meta.title);
    assert.equal(meta.twitterDescription, meta.description);
    assert.equal(meta.twitterImage, expectedOgImage);
    assert.equal(meta.twitterImageAlt, meta.ogImageAlt);

    assert.equal(meta.svgIcon, '/scanner.svg');
    assert.equal(meta.pngIcon, '/favicon-96x96.png');
    assert.equal(meta.appleTouchIcon, '/apple-touch-icon.png');

    assert.equal(seenTitles.has(meta.title), false, `duplicate title on ${route.path}`);
    assert.equal(seenDescriptions.has(meta.description), false, `duplicate description on ${route.path}`);
    seenTitles.add(meta.title);
    seenDescriptions.add(meta.description);

    if (route.jsonLdType === null) {
      assert.deepEqual(meta.jsonLdScripts, []);
    } else {
      assert.equal(meta.jsonLdScripts.length, 1);
      const schema = JSON.parse(meta.jsonLdScripts[0]);
      assert.equal(schema['@context'], 'https://schema.org');
      assert.equal(schema['@type'], route.jsonLdType);
      assert.equal(schema.url, expectedCanonical);
      assert.equal(schema.image, expectedOgImage);
      assert.equal(schema.description, meta.description);
    }
  }
});

test('serves social preview and icon assets with expected pixel dimensions', async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(`http://127.0.0.1:${server.port}/`);

  const assets = [
    { path: '/og-image.png', width: 1200, height: 630, contentType: 'image/png' },
    { path: '/favicon-96x96.png', width: 96, height: 96, contentType: 'image/png' },
    { path: '/apple-touch-icon.png', width: 180, height: 180, contentType: 'image/png' },
  ];

  for (const asset of assets) {
    const info = await page.evaluate(async (assetPath) => {
      const response = await fetch(assetPath);
      const blob = await response.blob();
      const bitmap = await createImageBitmap(blob);
      const result = {
        status: response.status,
        contentType: response.headers.get('content-type'),
        width: bitmap.width,
        height: bitmap.height,
      };
      bitmap.close();
      return result;
    }, asset.path);

    assert.equal(info.status, 200, `expected 200 for ${asset.path}`);
    assert.match(info.contentType ?? '', new RegExp(`^${asset.contentType}`));
    assert.equal(info.width, asset.width, `unexpected width for ${asset.path}`);
    assert.equal(info.height, asset.height, `unexpected height for ${asset.path}`);
  }
});
