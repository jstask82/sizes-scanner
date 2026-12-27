import { access, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preview } from 'astro';
import { chromium } from 'playwright';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const distDir = path.join(webRoot, 'dist');
const publicOutput = path.join(webRoot, 'public', 'og-image.png');
const distOutput = path.join(distDir, 'og-image.png');

try {
  await access(path.join(distDir, 'index.html'));
} catch {
  throw new Error('apps/web/dist/index.html is missing. Run "pnpm build:web" first.');
}

// Capture-only layout adjustments so the real home page hero fills 1200x630 cleanly
// without interactive CTAs, install bar, navigation links, or sections below the hero.
const captureCss = `
  html, body {
    width: 1200px !important;
    height: 630px !important;
    min-height: 630px !important;
    overflow: hidden !important;
  }
  .skip-link,
  .topbar nav,
  .topbar .version,
  .hero-actions,
  .install-bar,
  .install-note,
  .hero-card-footer,
  .home-hero ~ *,
  .footer {
    display: none !important;
  }
  .topbar {
    background: transparent !important;
    border-bottom-color: rgba(255, 255, 255, 0.06) !important;
  }
  .shell {
    width: calc(100% - 112px) !important;
    max-width: none !important;
  }
  .nav-inner {
    min-height: 4.5rem !important;
  }
  .brand {
    font-size: 1.55rem !important;
    gap: 0.75rem !important;
  }
  .brand img {
    width: 38px !important;
    height: 38px !important;
  }
  main#main-content {
    flex: 1 1 auto !important;
    display: flex !important;
    flex-direction: column !important;
    justify-content: center !important;
  }
  .home-page {
    padding-block-end: 0 !important;
    gap: 0 !important;
  }
  .home-hero {
    padding-block: 0 !important;
  }
  .home-hero::before {
    inset: -6rem -4rem !important;
  }
  .hero-grid {
    grid-template-columns: minmax(0, 1.06fr) minmax(0, 0.94fr) !important;
    gap: 2.75rem !important;
    align-items: center !important;
  }
  .hero-pill {
    font-size: 0.85rem !important;
    padding: 0.42rem 0.78rem !important;
  }
  .hero-copy h1 {
    font-size: 3.7rem !important;
    line-height: 1.04 !important;
    margin-block-start: 1.15rem !important;
  }
  .hero-lead {
    font-size: 1.24rem !important;
    line-height: 1.52 !important;
    margin-block-start: 1.15rem !important;
    max-inline-size: 33rem !important;
  }
  .hero-card {
    box-shadow: 0 24px 52px rgba(0, 0, 0, 0.45) !important;
  }
  .hero-card-title {
    font-size: 1.05rem !important;
  }
  .hero-metric dd {
    font-size: 1.4rem !important;
  }
  .hero-code-box {
    font-size: 0.86rem !important;
  }
`;

const server = await preview({
  root: webRoot,
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'silent',
});
const browser = await chromium.launch();

try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'networkidle' });
  await page.addStyleTag({ content: captureCss });
  await page.evaluate(() => document.fonts.ready);

  const png = await page.screenshot({ type: 'png' });
  await writeFile(publicOutput, png);
  await copyFile(publicOutput, distOutput);

  console.log(`Generated ${path.relative(process.cwd(), publicOutput)} (1200x630, ${png.length} bytes)`);
} finally {
  await browser.close();
  await server.stop();
}
