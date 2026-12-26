import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildInitialViewports, resolveLayoutConfig } from './layout.js';
import { sizesMatchers } from './playwright.js';
import { formatTerminalReport } from './report.js';
import { scanPage, scanSite } from './scanner.js';
import { evaluateSizesAtViewport } from './sizes.js';

const SVG_DATA_URI =
  'data:image/svg+xml,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"></svg>');

const HOME_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      main { padding: 0 20px; }
      .hero { display: block; width: calc(100vw - 32px); height: auto; }
      @media (min-width: 1024px) {
        .hero { width: clamp(320px, 45vw, 560px); }
      }
      .grid { display: grid; grid-template-columns: 1fr; gap: 32px; max-width: 1280px; margin: 0 auto; }
      .grid img { display: block; width: 100%; height: auto; }
      @media (min-width: 640px) {
        main { padding: 0 32px; }
        .grid { grid-template-columns: repeat(2, 1fr); }
      }
      @media (min-width: 768px) {
        .grid { grid-template-columns: repeat(3, 1fr); }
      }
    </style>
  </head>
  <body>
    <img
      class="hero"
      alt="Hero"
      src="${SVG_DATA_URI}"
      srcset="${SVG_DATA_URI} 560w, ${SVG_DATA_URI} 1120w"
      sizes="(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)"
    />
    <main>
      <div class="grid">
        <img
          alt="Drifting card"
          src="${SVG_DATA_URI}"
          srcset="${SVG_DATA_URI} 400w, ${SVG_DATA_URI} 800w"
          sizes="(min-width: 640px) calc(50vw - 96px), calc(100vw - 48px)"
        />
      </div>
      <a href="/second">Second Page</a>
    </main>
  </body>
</html>`;

const SECOND_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .fixed { display: block; width: 320px; height: auto; }
    </style>
  </head>
  <body>
    <img
      class="fixed"
      alt="Fixed banner"
      src="${SVG_DATA_URI}"
      srcset="${SVG_DATA_URI} 320w, ${SVG_DATA_URI} 640w"
      sizes="(min-width: 640px) 320px, (min-width: 1024px) 200px, 320px"
    />
  </body>
</html>`;

const startFixtureServer = async (): Promise<{ readonly server: Server; readonly baseUrl: string }> =>
  new Promise((resolve) => {
    const server = createServer((req, res) => {
      const address = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${address.port}`;
      if (req.url === '/missing' || req.url === '/server-error') {
        res.writeHead(req.url === '/missing' ? 404 : 500);
        res.end('Page unavailable');
        return;
      }
      if (req.url === '/base-page') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<base href="/catalog/"><a href="item/">Item</a>');
        return;
      }
      if (req.url === '/catalog/item/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<img width="100" height="100">');
        return;
      }
      if (req.url === '/sitemap-22.xml') {
        const entries = Array.from(
          { length: 22 },
          (_, i) => `<url><loc>${origin}/page/${i + 1}</loc></url>`,
        ).join('');
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<urlset>${entries}</urlset>`);
        return;
      }
      if (req.url === '/sitemap-2.xml') {
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(
          `<urlset><url><loc>${origin}/page/1</loc></url><url><loc>${origin}/page/2</loc></url></urlset>`,
        );
        return;
      }
      if (req.url === '/second' || req.url?.startsWith('/page/')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(SECOND_HTML);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(HOME_HTML);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });

describe('scanSite end-to-end with Playwright', () => {
  const state: { server?: Server; baseUrl?: string } = {};

  beforeAll(async () => {
    const started = await startFixtureServer();
    state.server = started.server;
    state.baseUrl = started.baseUrl;
  });

  it('fails when a page responds with an HTTP error', async () => {
    for (const [path, status] of [['missing', 404], ['server-error', 500]] as const) {
      await expect(scanSite({ urls: [`${state.baseUrl}/${path}`] })).rejects.toThrow(
        `Failed to load page "${state.baseUrl}/${path}" (HTTP ${status})`,
      );
    }
  });

  it('crawls base-relative links and preserves trailing slashes', async () => {
    const report = await scanSite({
      urls: [`${state.baseUrl}/base-page`], crawl: true, minViewport: 320, maxViewport: 384,
    });
    expect(report.pages.map(({ url }) => url)).toEqual([
      `${state.baseUrl}/base-page`, `${state.baseUrl}/catalog/item/`,
    ]);
    expect(report.pages[1]?.images).toHaveLength(1);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (!state.server) return resolve();
      state.server.close(() => resolve());
    });
  });

  it('discovers exact clamp/grid breakpoints, crawls links, and detects drift & unreachable sizes', async () => {
    const baseUrl = state.baseUrl ?? '';
    const report = await scanSite({
      urls: [baseUrl],
      crawl: true,
      maxPages: 5,
      unit: 'px',
    });

    expect(report.summary.pagesScanned).toBe(2);
    expect(report.summary.imagesScanned).toBe(3);
    expect(report.summary.pageLimitReached).toBe(false);
    expect(report.options.maxPages).toBe(5);

    const homePage = report.pages.find((page) => page.url === `${baseUrl}/`);
    expect(homePage).toBeDefined();

    const hero = homePage?.images.find((img) => img.alt === 'Hero');
    expect(hero?.audit.status).toBe('ok');
    expect(hero?.suggestedSizes).toBe(
      '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)',
    );
    expect(hero?.suggestedMaxWidth).toBe(992);

    const card = homePage?.images.find((img) => img.alt === 'Drifting card');
    expect(card?.audit.status).toBe('drift');
    expect(card?.suggestedSizes).toContain('(min-width: 768px) calc((100vw - 128px) / 3)');
    expect(card?.suggestedSizes).toContain('(min-width: 640px) calc(50vw - 48px)');
    expect(card?.suggestedSizes).toContain('calc(100vw - 40px)');
    expect(card?.fitMaxError).toBeLessThanOrEqual(1);
    expect(evaluateSizesAtViewport(card?.suggestedSizes ?? '', 1440)).toBeCloseTo(405.33, 0);
    expect(evaluateSizesAtViewport(card?.suggestedSizes ?? '', 1344)).toBeCloseTo(405.33, 0);
    expect(evaluateSizesAtViewport(card?.suggestedSizes ?? '', 768)).toBeCloseTo(213.33, 1);
    expect(evaluateSizesAtViewport(card?.suggestedSizes ?? '', 639)).toBe(599);

    const secondPage = report.pages.find((page) => page.url === `${baseUrl}/second`);
    const fixed = secondPage?.images.find((img) => img.alt === 'Fixed banner');
    expect(fixed?.audit.status).toBe('unreachable');
    expect(fixed?.audit.unreachableEntries).toEqual(['(min-width: 1024px) 200px']);
    expect(fixed?.suggestedSizes).toBe('320px');
  });

  it('scans all sitemap pages by default without stopping at 20', async () => {
    const baseUrl = state.baseUrl ?? '';
    const fullSitemap = await scanSite({
      urls: [],
      sitemap: `${baseUrl}/sitemap-22.xml`,
      minViewport: 320,
      maxViewport: 384,
    });
    expect(fullSitemap.summary.pagesScanned).toBe(22);
    expect(fullSitemap.summary.pageLimitReached).toBe(false);
    expect(fullSitemap.options.maxPages).toBeUndefined();
  });

  it('reports when maxPages truncates a sitemap or crawl', async () => {
    const baseUrl = state.baseUrl ?? '';
    const fastRange = { minViewport: 320, maxViewport: 384 };

    const exactSitemap = await scanSite({
      urls: [],
      sitemap: `${baseUrl}/sitemap-2.xml`,
      maxPages: 2,
      ...fastRange,
    });
    expect(exactSitemap.summary.pagesScanned).toBe(2);
    expect(exactSitemap.summary.pageLimitReached).toBe(false);
    expect(exactSitemap.options.maxPages).toBe(2);
    expect(formatTerminalReport(exactSitemap, { check: false, quiet: true, color: false })).not.toContain(
      'additional pages were skipped',
    );

    const cappedSitemap = await scanSite({
      urls: [],
      sitemap: `${baseUrl}/sitemap-22.xml`,
      maxPages: 2,
      ...fastRange,
    });
    expect(cappedSitemap.summary.pagesScanned).toBe(2);
    expect(cappedSitemap.summary.pageLimitReached).toBe(true);
    expect(cappedSitemap.options.maxPages).toBe(2);
    expect(formatTerminalReport(cappedSitemap, { check: false, quiet: true, color: false })).toContain(
      'Note: Reached the 2-page limit; additional pages were skipped. Use --max-pages to scan more.',
    );

    const exactCrawl = await scanSite({
      urls: [baseUrl],
      crawl: true,
      maxPages: 2,
      ...fastRange,
    });
    expect(exactCrawl.summary.pagesScanned).toBe(2);
    expect(exactCrawl.summary.pageLimitReached).toBe(false);

    const cappedCrawl = await scanSite({
      urls: [baseUrl],
      crawl: true,
      maxPages: 1,
      ...fastRange,
    });
    expect(cappedCrawl.summary.pagesScanned).toBe(1);
    expect(cappedCrawl.summary.pageLimitReached).toBe(true);
    expect(cappedCrawl.options.maxPages).toBe(1);

    await expect(scanSite({ urls: [baseUrl], maxPages: 0 })).rejects.toThrow(/maxPages/);
  });

  it('limits suggestion error to 1px for a 5px audit tolerance and handles sub-0.25px tolerances', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<img sizes="50vw" style="display: block; width: calc(50vw + 1.5px); height: 10px">');
      const range = { minViewport: 320, maxViewport: 448 };

      for (const [tolerance, status, maxError] of [[5, 'ok', 1], [0.25, 'drift', 0.25]] as const) {
        const { images, measuredViewports } = await scanPage(page, { ...range, tolerance });
        const image = images[0]!;
        expect(image.audit.maxDrift).toBe(1.5);
        expect(image.audit.status).toBe(status);
        for (const viewport of measuredViewports) {
          const suggested = evaluateSizesAtViewport(image.suggestedSizes, viewport);
          expect(Math.abs(suggested - (viewport / 2 + 1.5))).toBeLessThanOrEqual(maxError);
        }
      }

      await page.setContent(
        '<img sizes="50vw" style="display: block; width: calc((100vw - 40px) / 3); height: 10px">',
      );
      const tight = await scanPage(page, { ...range, tolerance: 0.1 });
      expect(tight.images[0]?.suggestedSizes).toBe('calc((100vw - 40px) / 3)');
      expect(tight.images[0]?.fitMaxError).toBeLessThanOrEqual(0.1);
    } finally {
      await browser.close();
    }
  });

  it('scans an existing Playwright page via scanPage & sizesMatchers and restores viewport/DOM', async () => {
    const baseUrl = state.baseUrl ?? '';
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1111, height: 777 } });
      await page.goto(baseUrl, { waitUntil: 'networkidle' });

      const scanned = await scanPage(page);
      expect(scanned.images).toHaveLength(2);
      expect(page.viewportSize()).toEqual({ width: 1111, height: 777 });

      const leftoverArtifacts = await page.evaluate(
        () =>
          document.querySelectorAll('[data-sizes-scanner-id], [data-sizes-scanner-style]').length,
      );
      expect(leftoverArtifacts).toBe(0);

      const failMatch = await sizesMatchers.toHaveAccurateImageSizes(page);
      expect(failMatch.pass).toBe(false);
      expect(failMatch.message()).toContain('Drifting card');
      expect(failMatch.message()).toContain('suggested:');

      const passMatch = await sizesMatchers.toHaveAccurateImageSizes(page, {
        selector: '.hero',
      });
      expect(passMatch.pass).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it('audits the sizes entry that matches the browser at each viewport', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>
          img { display: block; width: 100vw; height: 10px }
          @media (orientation: landscape) { img { width: 50vw } }
        </style>
        <img sizes="(orientation: landscape) 50vw, 100vw">
        <img loading="lazy" sizes="auto, (orientation: landscape) 50vw, 100vw">
        <img sizes="(orientation: landscape) 100vw, 50vw">
        <img sizes="(orientation: landscape) 50vw">
      `);
      for (const height of [600, 800, 1000]) {
        await page.setViewportSize({ width: 800, height });
        const { images } = await scanPage(page, { minViewport: 799, maxViewport: 801, extraViewports: [800] });
        expect(images.map(({ audit }) => audit.status)).toEqual(['ok', 'ok', 'drift', 'ok']);
        expect(images[0]?.audit.maxDrift).toBe(0);
        expect(images[2]?.audit.maxDrift).toBe(400.5);
      }
    } finally {
      await browser.close();
    }
  });

  it('reports auto sizes without lazy loading through scanPage and the Playwright matcher', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <img id="eager" loading="eager" sizes="auto" width="100" height="100">
        <img id="implicit" sizes="auto, 100vw" width="100" height="100">
        <img id="lazy" loading="LAZY" sizes="auto, 100vw" width="100" height="100">
      `);
      const report = await scanPage(page, { minViewport: 320, maxViewport: 384 });
      expect(report.images.map(({ audit }) => audit.status)).toEqual(['invalid', 'invalid', 'drift']);
      expect(report.images[0]?.audit.issues).toEqual(['sizes="auto" requires loading="lazy"']);
      expect(report.images[1]?.audit.issues).toEqual(['sizes="auto" requires loading="lazy"']);
      const matcher = await sizesMatchers.toHaveAccurateImageSizes(page, {
        selector: '#eager',
        minViewport: 320,
        maxViewport: 384,
        requireAutoFallback: true,
      });
      expect(matcher.pass).toBe(false);
      expect(matcher.message()).toContain('sizes="auto" requires loading="lazy"');
    } finally {
      await browser.close();
    }
  });

  it('always audits lazy auto fallbacks and optionally requires one', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>img { display: block; width: 200px; height: 100px; }</style>
        <img id="missing" loading="lazy" sizes="auto">
        <img id="correct" loading="lazy" sizes="AUTO, 200px">
        <img id="spaced" loading="lazy" sizes="auto , 200px">
        <img id="drift" loading="lazy" sizes="auto, 100vw">
        <img id="invalid" loading="lazy" sizes="auto, nonsense">
        <img id="unreachable" loading="lazy" sizes="auto, (min-width: 320px) 200px, (min-width: 350px) 200px, 200px">
      `);
      const options = { minViewport: 320, maxViewport: 384 };
      const skipped = await scanPage(page, options);
      expect(skipped.images.map(({ audit }) => audit.status)).toEqual(['auto', 'ok', 'ok', 'drift', 'invalid', 'unreachable']);
      expect(skipped.images[2]?.suggestedSizes).toBe('auto, 200px');
      expect(skipped.images[3]?.suggestedSizes).toBe('auto, 200px');
      const report = await scanPage(page, { ...options, requireAutoFallback: true });
      expect(report.images.map(({ audit }) => audit.status)).toEqual(['missing', 'ok', 'ok', 'drift', 'invalid', 'unreachable']);
      expect(report.images[0]?.audit.issues).toContain('Missing explicit sizes fallback after auto');
      expect(report.images[0]?.suggestedSizes).toBe('auto, 200px');
      expect(report.images[3]?.audit.maxDrift).toBe(184);
      expect(report.images[4]?.audit.issues[0]).toContain('Invalid sizes fallback');
      const matcher = await sizesMatchers.toHaveAccurateImageSizes(page, { ...options, requireAutoFallback: true, selector: '#missing' });
      expect(matcher.pass).toBe(false);
      expect(matcher.message()).toContain('sizes="auto, 200px"');
      const passing = await sizesMatchers.toHaveAccurateImageSizes(page, { ...options, requireAutoFallback: true, selector: '#correct' });
      expect(passing.pass).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it('optionally requires srcset on images or picture sources', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>img { display: block; width: 200px; height: 100px; }</style>
        <img id="plain" src="${SVG_DATA_URI}">
        <picture><img id="empty-picture" src="${SVG_DATA_URI}"></picture>
        <picture><source srcset="${SVG_DATA_URI} 200w"><img id="picture-source" sizes="200px" src="${SVG_DATA_URI}"></picture>
        <img id="with-srcset" sizes="200px" srcset="${SVG_DATA_URI} 200w" src="${SVG_DATA_URI}">
        <img id="blank" srcset="  " src="${SVG_DATA_URI}">
      `);
      const options = { minViewport: 320, maxViewport: 384 };
      const defaults = await scanPage(page, options);
      expect(defaults.images.every((image) => image.audit.issues.length === 0)).toBe(true);
      expect(defaults.images.map((image) => image.warnings.length)).toEqual([1, 1, 0, 0, 1]);
      const defaultMatcher = await sizesMatchers.toHaveAccurateImageSizes(page, { ...options, selector: '#plain' });
      expect(defaultMatcher.pass).toBe(true);
      const report = await scanPage(page, { ...options, requireSrcset: true });
      expect(report.images.map((image) => image.audit.status)).toEqual(['missing-srcset', 'missing-srcset', 'ok', 'ok', 'missing-srcset']);
      expect(report.images.every((image) => image.warnings.length === 0)).toBe(true);
      const matcher = await sizesMatchers.toHaveAccurateImageSizes(page, { ...options, requireSrcset: true, selector: '#plain' });
      expect(matcher.pass).toBe(false);
      expect(matcher.message()).toContain('No srcset found');
      expect(matcher.message()).toContain('suggested: sizes="200px"');
      expect(matcher.message()).toContain('widths:');
    } finally {
      await browser.close();
    }
  });

  it('allows density-only srcsets without sizes and audits picture source sizes', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>
          img { display: block; width: 200px; height: 100px; }
          @media (min-width: 640px) { #art-directed { width: 400px; } }
        </style>
        <img id="density-img" src="${SVG_DATA_URI}" srcset="${SVG_DATA_URI} 1x, ${SVG_DATA_URI} 2x">
        <picture>
          <source srcset="${SVG_DATA_URI} 1x, ${SVG_DATA_URI} 2x">
          <img id="density-picture" src="${SVG_DATA_URI}">
        </picture>
        <picture>
          <source srcset="${SVG_DATA_URI} 400w" sizes="200px">
          <img id="picture-source-sizes" src="${SVG_DATA_URI}">
        </picture>
        <picture>
          <source srcset="${SVG_DATA_URI} 400w" sizes="500px">
          <img id="picture-source-drift" src="${SVG_DATA_URI}">
        </picture>
        <picture>
          <source media="(min-width: 640px)" srcset="${SVG_DATA_URI} 800w" sizes="400px">
          <img id="art-directed" srcset="${SVG_DATA_URI} 400w" sizes="200px" src="${SVG_DATA_URI}">
        </picture>
        <picture>
          <source srcset="${SVG_DATA_URI} 400w">
          <img id="picture-missing-sizes" src="${SVG_DATA_URI}">
        </picture>
      `);
      const report = await scanPage(page, {
        minViewport: 320,
        maxViewport: 768,
        requireSrcset: true,
      });
      expect(report.images.map((img) => [img.selector, img.audit.status])).toEqual([
        ['#density-img', 'no-sizes'],
        ['#density-picture', 'no-sizes'],
        ['#picture-source-sizes', 'ok'],
        ['#picture-source-drift', 'drift'],
        ['#art-directed', 'ok'],
        ['#picture-missing-sizes', 'missing'],
      ]);
      expect(report.images[3]?.audit.maxDrift).toBe(300);
    } finally {
      await browser.close();
    }
  });

  it('audits supported picture sources and warns about sizes and format preference', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
        <style>img { display:block; width:200px; height:100px }</style>
        <picture>
          <source type="image/x-unsupported" srcset="${SVG_DATA_URI} 800w" sizes="200px">
          <source type="image/svg+xml" srcset="${SVG_DATA_URI} 800w" sizes="900px">
          <img id="typed" src="${SVG_DATA_URI}" sizes="200px">
        </picture>
        <picture>
          <source type="image/webp" srcset="${SVG_DATA_URI} 800w">
          <source type="image/avif" srcset="${SVG_DATA_URI} 800w" sizes="200px">
          <img id="order" src="${SVG_DATA_URI}" sizes="200px">
        </picture>
        <picture>
          <source media="(max-width: 500px)" type="image/webp" srcset="${SVG_DATA_URI} 800w" sizes="200px">
          <source media="(min-width: 501px)" type="image/avif" srcset="${SVG_DATA_URI} 800w" sizes="200px">
          <img id="different-media" src="${SVG_DATA_URI}" sizes="200px">
        </picture>
      `);
      const options = { minViewport: 320, maxViewport: 384 };
      await page.evaluate(() => {
        (window as Window & { sourceProbeMutations?: number }).sourceProbeMutations = 0;
        new MutationObserver((records) => {
          (window as Window & { sourceProbeMutations?: number }).sourceProbeMutations! += records.length;
        }).observe(document.body, { childList: true, subtree: true });
      });
      const report = await scanPage(page, options);
      expect(await page.evaluate(() => (window as Window & { sourceProbeMutations?: number }).sourceProbeMutations)).toBe(0);
      expect(report.images[0]?.audit.status).toBe('drift');
      expect(report.images[0]?.audit.maxDrift).toBe(700);
      expect(report.images[0]?.warnings.join(' ')).toContain('different sizes');
      expect(report.images[1]?.warnings.join(' ')).toContain('preferred format order');
      expect(report.images[2]?.warnings).toEqual([]);
      const custom = await scanPage(page, { ...options, pictureFormatOrder: ['image/webp', 'image/avif'] });
      expect(custom.images[1]?.warnings).toEqual([]);
      const disabled = await scanPage(page, { ...options, pictureFormatOrder: false });
      expect(disabled.images[1]?.warnings).toEqual([]);
      expect(disabled.images[0]?.warnings.join(' ')).toContain('different sizes');
    } finally {
      await browser.close();
    }
  });

  it('flags media types inside sizes attributes as invalid', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>img { display: block; width: 200px; height: 100px; }</style>
        <img src="${SVG_DATA_URI}" srcset="${SVG_DATA_URI} 200w" sizes="screen and (min-width: 100px) 200px, 999px">
      `);
      const report = await scanPage(page, { minViewport: 320, maxViewport: 384 });
      expect(report.images[0]?.audit.status).toBe('invalid');
      expect(report.images[0]?.audit.issues[0]).toContain('Media types are not valid in sizes attributes');

      await page.setContent(`
        <style>img { display: block; width: 200px; height: 100px; }</style>
        <img id="general-enclosed" src="${SVG_DATA_URI}" sizes="(nonsense) 999px, 200px">
        <img id="unreached-pct" src="${SVG_DATA_URI}" sizes="(min-width: 2500px) 50%, 200px">
        <img id="negative-len" src="${SVG_DATA_URI}" sizes="-100px, 200px">
      `);
      const invalidReport = await scanPage(page, { minViewport: 320, maxViewport: 384 });
      expect(invalidReport.images.map((img) => img.audit.status)).toEqual([
        'invalid',
        'invalid',
        'invalid',
      ]);
    } finally {
      await browser.close();
    }
  });

  it('bounds suggestedMaxWidth and suggestedWidths to the viewports where an image is visible', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          #mobile-only { display: block; width: calc(100vw - 32px); height: 100px; }
          @media (min-width: 768px) { #mobile-only { display: none; } }
          #desktop-only { display: none; width: 50vw; height: 100px; }
          @media (min-width: 1024px) { #desktop-only { display: block; } }
        </style>
        <img id="mobile-only" src="${SVG_DATA_URI}">
        <img id="desktop-only" src="${SVG_DATA_URI}">
      `);
      const report = await scanPage(page, { minViewport: 320, maxViewport: 1920 });
      const mobileOnly = report.images.find((img) => img.selector === '#mobile-only');
      expect(mobileOnly?.suggestedSizes).toBe('calc(100vw - 32px)');
      expect(mobileOnly?.suggestedMaxWidth).toBe(735);
      expect(Math.max(...(mobileOnly?.suggestedWidths ?? []))).toBe(1470);

      const desktopOnly = report.images.find((img) => img.selector === '#desktop-only');
      expect(desktopOnly?.suggestedSizes).toBe('50vw');
      expect(desktopOnly?.suggestedMaxWidth).toBe(960);
      expect(desktopOnly?.suggestedWidths[0]).toBe(512);
    } finally {
      await browser.close();
    }
  });

  it('compares sizes to the image content box without padding or border', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>
          img { display: block; height: 100px; padding: 16px; border: 4px solid; }
          #content { width: 200px; box-sizing: content-box; }
          #border { width: 240px; box-sizing: border-box; }
          #hidden { display: none; width: 200px; }
        </style>
        <img id="content" sizes="200px" srcset="${SVG_DATA_URI} 800w">
        <img id="border" sizes="200px" srcset="${SVG_DATA_URI} 800w">
        <img id="hidden" sizes="200px" srcset="${SVG_DATA_URI} 800w">
      `);
      const report = await scanPage(page, { minViewport: 320, maxViewport: 384 });
      expect(report.images.map(({ selector, audit, suggestedSizes }) =>
        [selector, audit.status, suggestedSizes])).toEqual([
        ['#content', 'ok', '200px'], ['#border', 'ok', '200px'],
      ]);
    } finally {
      await browser.close();
    }
  });

  it('derives the maximum from the visible range for a decreasing width', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`
        <style>img { display:block; width:calc(560px - 20vw); height:100px; }</style>
        <img src="${SVG_DATA_URI}" sizes="calc(560px - 20vw)" srcset="${SVG_DATA_URI} 800w">
      `);
      const report = await scanPage(page, { minViewport: 800, maxViewport: 992 });
      expect(report.images[0]?.suggestedSizes).toBe('calc(560px - 20vw)');
      expect(report.images[0]?.suggestedMaxWidth).toBe(400);
      expect(Math.max(...(report.images[0]?.suggestedWidths ?? []))).toBe(800);
    } finally {
      await browser.close();
    }
  });

  it('matches Chromium when media query thresholds depend on viewport width', async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
      const query = '(min-width: calc(50vw + 400px))';
      const sizes = `${query} 200px, 100px`;
      for (const viewport of [500, 799, 800, 801]) {
        await page.setViewportSize({ width: viewport, height: 900 });
        const matches = await page.evaluate((value) => matchMedia(value).matches, query);
        expect(evaluateSizesAtViewport(sizes, viewport)).toBe(matches ? 200 : 100);
      }
    } finally {
      await browser.close();
    }
  });

  it('discovers JS-mounted responsive images, escapes special IDs, and suppresses scrollbars under strict CSP', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 400 } });
      await page.setContent(`<!doctype html>
        <html>
          <head>
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; img-src data:;">
          </head>
          <body>
            <div>
              <div id="mount"></div>
            </div>
            <script>
              const pageSheet = new CSSStyleSheet();
              pageSheet.replaceSync('body { margin: 0; } #spacer { height: 2000px; } #\\:r1\\: { display: block; width: 100%; height: 80px; }');
              document.adoptedStyleSheets = [pageSheet];
              const mql = window.matchMedia('(max-width: 767px)');
              const render = () => {
                const mount = document.getElementById('mount');
                mount.replaceChildren();
                if (mql.matches) {
                  const img = document.createElement('img');
                  img.id = ':r1:';
                  img.src = '${SVG_DATA_URI}';
                  img.srcset = '${SVG_DATA_URI} 400w, ${SVG_DATA_URI} 800w';
                  img.sizes = '100vw';
                  mount.append(img);
                }
              };
              mql.addEventListener('change', render);
              render();
            </script>
          </body>
        </html>`);

      const report = await scanPage(page, { minViewport: 320, maxViewport: 1200 });
      expect(report.images).toHaveLength(1);
      const dynamicImg = report.images[0]!;
      expect(dynamicImg.selector).toBe('#\\:r1\\:');
      expect(dynamicImg.audit.status).toBe('ok');
      expect(dynamicImg.suggestedSizes).toBe('100vw');
      expect(dynamicImg.suggestedMaxWidth).toBe(767);
      expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(1);
    } finally {
      await browser.close();
    }
  });

  it('deduplicates same-origin redirects and ignores crawled links redirecting cross-origin', async () => {
    const externalServer = createServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><a href="/escaped">Escaped</a><img src="" style="display:block;width:100px;height:50px"></body></html>');
    });
    await new Promise<void>((resolve) => externalServer.listen(0, '127.0.0.1', () => resolve()));
    const externalOrigin = `http://127.0.0.1:${(externalServer.address() as AddressInfo).port}`;

    const redirectServer = createServer((req, res) => {
      if (req.url === '/external-redirect') {
        res.writeHead(302, { location: `${externalOrigin}/landing` });
        res.end();
        return;
      }
      if (req.url === '/old-second') {
        res.writeHead(301, { location: '/second' });
        res.end();
        return;
      }
      if (req.url === '/second') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(SECOND_HTML);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><body><a href="/second">Second</a><a href="/old-second">Old</a><a href="/external-redirect">Ext</a></body></html>`,
      );
    });
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', () => resolve()));
    const redirectOrigin = `http://127.0.0.1:${(redirectServer.address() as AddressInfo).port}`;

    try {
      const report = await scanSite({
        urls: [redirectOrigin],
        crawl: true,
        minViewport: 320,
        maxViewport: 384,
      });
      expect(report.pages.map((p) => p.url)).toEqual([
        `${redirectOrigin}/`,
        `${redirectOrigin}/second`,
      ]);
    } finally {
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
      await new Promise<void>((resolve) => externalServer.close(() => resolve()));
    }
  });

  it('rejects non-positive or non-finite extraViewports while clamping out-of-range values to minViewport..maxViewport', () => {
    for (const invalid of [[0], [-10], [Number.NaN], [Number.POSITIVE_INFINITY], [640, -1]]) {
      expect(() => resolveLayoutConfig({ extraViewports: invalid })).toThrow(
        /extraViewports must contain only positive finite numbers/,
      );
    }

    const config = resolveLayoutConfig({
      minViewport: 320,
      maxViewport: 1920,
      extraViewports: [200, 375, 2560],
    });
    expect(config.extraViewports).toEqual([200, 375, 2560]);

    const initial = buildInitialViewports(
      config.minViewport,
      config.maxViewport,
      config.extraViewports,
    );
    expect(initial).toContain(375);
    expect(initial).not.toContain(200);
    expect(initial).not.toContain(2560);
  });
});
