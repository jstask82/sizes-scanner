# sizes-scanner

Playwright CLI tool and TypeScript library that scans live web pages across viewports, pinpoints exact layout breakpoints via adaptive binary search, and suggests accurate HTML `sizes` and responsive `srcset` `widths` attributes — plus a `--check` CI mode to catch drift and unreachable `sizes` entries.

## Features

- **Adaptive Breakpoint Discovery**: Sweeps viewports (`320px..1920px`) and runs batched binary search to pinpoint exact `1px` breakpoint transitions — including non-standard `clamp()` and container `max-width` knees.
- **Clean Piecewise-Linear `sizes` Synthesis**: Fits globally minimal linear segments and snaps to readable CSS expressions (`560px`, `45vw`, `calc(100vw - 32px)`, `calc((100vw - 128px) / 3)`). Supports `--unit px` (default) and `--unit rem`.
- **Responsive `widths` Derivation**: Automatically derives compact `1x`/`2x` (or custom DPR) `srcset` width arrays from the fitted `sizes`.
- **CI Audit Mode (`--check`)**: Validates existing `sizes` attributes against measured browser widths using `@csstools/*` parsers, detects shadowed/unreachable media queries, and exits with code `1` on issues.
- **Multi-Page Discovery**: Scan single URLs, crawl same-origin internal links (`--crawl`), or load routes from a `sitemap.xml` / sitemap index (`--sitemap`).
- **Scrollbar-Independent**: Suppresses scrollbar gutters during measurement so results are deterministic across macOS, Linux, and Windows CI.

## Usage

```bash
pnpm install
pnpm exec playwright install chromium
pnpm build

# Suggest sizes & widths for a page
node dist/cli.js http://localhost:4321

# Suggest in rem units
node dist/cli.js http://localhost:4321 --unit rem

# Crawl up to 15 same-origin pages and fail CI on drift > 2px
node dist/cli.js http://localhost:4321 --crawl --max-pages 15 --check --tolerance 2

# Scan routes from a sitemap and output JSON
node dist/cli.js --sitemap https://example.com/sitemap-index.xml --json
```

## Playwright Test Integration

Use `sizesMatchers` or `scanPage(page, options)` directly on your existing `@playwright/test` `page` fixture (reusing `baseURL`, `webServer`, traces, and auth without launching a second browser):

```ts
import { test, expect as baseExpect } from '@playwright/test';
import { sizesMatchers } from 'sizes-scanner/playwright';

const expect = baseExpect.extend(sizesMatchers);

test('responsive image sizes match rendered layout', async ({ page }) => {
  await page.goto('/djs', { waitUntil: 'networkidle' });
  await expect(page).toHaveAccurateImageSizes({ tolerance: 1 });
});
```

On failure, the matcher reports the exact drift/unreachable entries together with the suggested `sizes` and `widths` values.

## Development

```bash
pnpm test        # Unit + Playwright integration tests
pnpm check       # TypeScript strict type-checking
pnpm build       # Compile ESM + declarations to dist/
```
