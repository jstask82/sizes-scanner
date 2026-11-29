import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sizesMatchers } from './playwright.js';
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
      if (req.url === '/second') {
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

    const homePage = report.pages.find((page) => page.url === `${baseUrl}/`);
    expect(homePage).toBeDefined();

    const hero = homePage?.images.find((img) => img.alt === 'Hero');
    expect(hero?.audit.status).toBe('ok');
    expect(hero?.suggestedSizes).toBe(
      '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)',
    );
    expect(hero?.suggestedMaxWidth).toBe(991);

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
        <img id="drift" loading="lazy" sizes="auto, 100vw">
        <img id="invalid" loading="lazy" sizes="auto, nonsense">
        <img id="unreachable" loading="lazy" sizes="auto, (min-width: 320px) 200px, (min-width: 350px) 200px, 200px">
      `);
      const options = { minViewport: 320, maxViewport: 384 };
      const skipped = await scanPage(page, options);
      expect(skipped.images.map(({ audit }) => audit.status)).toEqual(['auto', 'ok', 'drift', 'invalid', 'unreachable']);
      expect(skipped.images[2]?.suggestedSizes).toBe('auto, 200px');
      const report = await scanPage(page, { ...options, requireAutoFallback: true });
      expect(report.images.map(({ audit }) => audit.status)).toEqual(['missing', 'ok', 'drift', 'invalid', 'unreachable']);
      expect(report.images[0]?.audit.issues).toContain('Missing explicit sizes fallback after auto');
      expect(report.images[0]?.suggestedSizes).toBe('auto, 200px');
      expect(report.images[2]?.audit.maxDrift).toBe(184);
      expect(report.images[3]?.audit.issues[0]).toContain('Invalid sizes fallback');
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
});
