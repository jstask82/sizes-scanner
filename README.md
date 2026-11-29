# sizes-scanner

Playwright CLI tool and TypeScript library that scans live web pages across viewports, detects layout breakpoints through adaptive sampling, and suggests HTML `sizes` and responsive `srcset` `widths` attributes — plus a `--check` CI mode to catch drift and unreachable `sizes` entries.

Writing and maintaining `sizes` attributes by hand is notoriously error-prone: forget to divide grid gaps by the column count, tweak a container's padding, or order `min-width` queries backwards, and browsers silently download images that are either blurry or twice as large as needed.

```text
$ sizes-scanner http://localhost:4321/djs --check

http://localhost:4321/djs (6 images, 86 viewports)

  [1] "Hero"  OK
    current:   sizes="(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)"
    suggested: sizes="(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)"
    widths:    [288, 435, 560, 657, 870, 1120, 1313, 1982] (max 1x: 991px, fit err: 0.01px)

  [2] "DJ Card"  DRIFT
    current:   sizes="(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 160px), calc(100vw - 48px)"
    suggested: sizes="(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 40px), (min-width: 768px) calc((100vw - 128px) / 3), (min-width: 640px) calc(50vw - 48px), calc(100vw - 40px)"
    widths:    [216, 296, 336, 432, 592, 599, 820, 1198] (max 1x: 599px, fit err: 0.01px)
    ✗ Max drift 120.0px at 1024px viewport (rendered 216.0px vs sizes 96.0px)
```

## Features

- **Adaptive Breakpoint Discovery**: Sweeps viewports (`320px..1920px`) and refines detected layout transitions, including `clamp()` and container `max-width` knees. Narrow changes between sampled viewports can be missed; use `extraViewports` for known breakpoints.
- **Clean Piecewise-Linear `sizes` Synthesis**: Fits globally minimal linear segments and snaps to readable CSS expressions (`560px`, `45vw`, `calc(100vw - 32px)`, `calc((100vw - 128px) / 3)`). Supports `--unit px` (default) and `--unit rem`.
- **Responsive `widths` & `maxWidth` Derivation**: Derive compact `1x`/`2x` `srcset` width arrays and exact maximum 1x pixel widths directly from `sizes` as a single source of truth.
- **CI Audit Mode (`--check`) & Playwright Matcher**: Validate existing `sizes` attributes against real browser layouts using `@csstools/*` parsers, catch shadowed/unreachable media queries, and fail CI on drift.
- **Multi-Page Discovery**: Scan explicit URLs, crawl same-origin links (`--crawl`), or load routes from a `sitemap.xml` / sitemap index (`--sitemap`).
- **Scrollbar-Independent**: Suppresses scrollbar gutters during measurement so results are deterministic across macOS, Linux, and Windows CI.

## Quick Start

Requires Node.js 22 or later.

### Install in a project

Once `sizes-scanner` is available from your npm registry, install it as a development dependency and install Playwright's Chromium browser:

```bash
npm install --save-dev sizes-scanner
npx playwright install chromium

# Scan a running site and fail if issues are found
npx sizes-scanner http://localhost:4321 --check
```

For a Playwright test suite, also install `@playwright/test` and use the matcher shown below. The site to scan must be running and reachable when the command or test runs.

### Run from the repository

```bash
pnpm install
pnpm exec playwright install chromium
pnpm build

# Suggest sizes & widths for a page
node dist/cli.js http://localhost:4321

# Suggest in rem units
node dist/cli.js http://localhost:4321 --unit rem

# Crawl up to 15 same-origin pages and fail CI on drift > 1px
node dist/cli.js http://localhost:4321 --crawl --max-pages 15 --check

# Scan routes from a sitemap and output JSON
node dist/cli.js --sitemap https://example.com/sitemap-index.xml --json
```

## Real-World Recipes

### 1. Derive Single-URL Widths for Preloaded Placeholders & LCP Candidates (`deriveMaxWidthFromSizes`)

Responsive `<picture>` elements can adapt across breakpoints, but **single-URL contexts** — such as a preloaded low-quality AVIF placeholder (`<link rel="preload" as="image">` + CSS `background-image`), a non-responsive CSS background, or a single CDN crop request — need **one concrete pixel width** at build time. Sizing a hero placeholder to the exact max 1x width avoids heavy upscaling and lets it act as an early **LCP candidate** (depending on browser entropy and timing heuristics) while the full-resolution `srcset` image loads.

Often the largest rendered width isn't on desktop at all: for `(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)`, the image is widest just below the `1024px` breakpoint (`1023 - 32 = 991px`). Instead of manually calculating and hardcoding `991`, derive both the max 1x width and `srcset` widths directly from `sizes`:

```ts
import { getImage } from 'astro:assets';
import { deriveMaxWidthFromSizes, deriveWidthsFromSizes } from 'sizes-scanner';
import heroImage from '@/assets/hero.webp';

// Single source of truth
const heroSizes = '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)';

// Evaluates every breakpoint interval in first-match order → 991
const heroMaxWidth = deriveMaxWidthFromSizes(heroSizes);

// Derives compact 1x/2x srcset widths → [288, 435, 560, 657, 870, 1120, 1313, 1982]
const heroWidths = deriveWidthsFromSizes(heroSizes);

// Preloadable low-quality AVIF placeholder at max 1x width (can serve as an early LCP candidate)
const heroPlaceholder = await getImage({
  src: heroImage,
  width: heroMaxWidth,
  height: Math.round((heroImage.height / heroImage.width) * heroMaxWidth),
  format: 'avif',
  quality: 'low',
});
```

Whenever your layout or `sizes` string changes, `heroMaxWidth` and `heroWidths` stay in sync automatically — no stale magic numbers left behind.

### 2. Generate Optimal `srcset` `widths` Without Guessing (`deriveWidthsFromSizes`)

Manually maintaining `widths={[...]}` arrays next to `sizes` either creates unused oversized variants (slowing down builds and bloating image caches) or leaves large gaps between sizes. `deriveWidthsFromSizes` samples every breakpoint range for `1x` and `2x` (or custom DPRs), coalesces nearby candidates upward and inserts intermediate widths within variable layout ranges:

For a fixed rendered width, the selected densities determine the candidates directly: `28px` at the default `1x` and `2x` produces `[28, 56]`, without an extra width between them. For a viewport-dependent width such as `calc(100vw - 64px)`, the function adds intermediate widths within the range reached between the configured minimum and maximum viewports.

For example, `(min-width: 800px) 300px, 50vw` combines a fixed width of `300px` with a variable width below `800px`. The fixed width contributes `300px` and `600px` candidates at `1x` and `2x`; the variable range can contribute additional candidates between them. Separate fixed widths do not create intermediate candidates between each other.

```ts
import { deriveWidthsFromSizes } from 'sizes-scanner';

const cardSizes =
  '(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 40px), (min-width: 768px) calc((100vw - 128px) / 3), (min-width: 640px) calc(50vw - 48px), calc(100vw - 40px)';

deriveWidthsFromSizes(cardSizes);
// → [216, 296, 336, 432, 592, 599, 820, 1198]

// Include 3x DPR for high-density mobile screens
deriveWidthsFromSizes('(min-width: 640px) 320px, calc(100vw - 40px)', {
  densities: [1, 2, 3],
});
// → [320, 410, 640, 960, 1229, 1797]
```

### 3. Catch CSS / `sizes` Drift Automatically in Playwright CI (`sizesMatchers`)

When a designer tweaks grid columns, container `max-width`, or mobile padding (`px-5` → `px-6`), CSS updates immediately while `sizes` silently drifts. Plug `sizesMatchers` into `@playwright/test` to verify every route against real rendered widths — and get copy-pasteable `sizes` & `widths` suggestions whenever a test fails:

```ts
import { expect as baseExpect, test } from '@playwright/test';
import { sizesMatchers } from 'sizes-scanner/playwright';

const expect = baseExpect.extend(sizesMatchers);

test('image sizes match rendered layout on /djs', async ({ page }) => {
  await page.goto('/djs', { waitUntil: 'load' });
  await expect(page).toHaveAccurateImageSizes();
});
```

You can also derive `extraViewports` directly from your Tailwind config via `deriveViewportBoundariesFromSizes` so custom framework screens (like `xs: '23.4375rem'`) are always explicitly included on both sides (`374px` & `375px`):

```ts
import { expect as baseExpect, test } from '@playwright/test';
import { deriveViewportBoundariesFromSizes } from 'sizes-scanner';
import { sizesMatchers } from 'sizes-scanner/playwright';
import defaultTheme from 'tailwindcss/defaultTheme';
import tailwindConfig from '../tailwind.config.mjs';

const expect = baseExpect.extend(sizesMatchers);

const TAILWIND_VIEWPORTS = Object.values({
  ...defaultTheme.screens,
  ...tailwindConfig.theme.extend.screens,
}).flatMap((screen) => deriveViewportBoundariesFromSizes(`(min-width: ${screen}) 1px, 1px`));

test('image sizes match layout across all Tailwind breakpoints', async ({ page }) => {
  await page.goto('/djs', { waitUntil: 'load' });
  await expect(page).toHaveAccurateImageSizes({ extraViewports: TAILWIND_VIEWPORTS });
});
```

### 4. Catch Dead / Shadowed `sizes` Rules at Build Time (`findUnreachableSizeEntries`)

Browsers stop at the **first** matching media condition in `sizes`. Putting smaller `min-width` breakpoints first silently disables every rule after them:

```ts
import { deriveMaxWidthFromSizes, findUnreachableSizeEntries } from 'sizes-scanner';

const brokenSizes = '(min-width: 640px) 50vw, (min-width: 1024px) 25vw, 100vw';

findUnreachableSizeEntries(brokenSizes);
// → ['(min-width: 1024px) 25vw']

// deriveMaxWidthFromSizes() and deriveWidthsFromSizes() also throw at build time
deriveMaxWidthFromSizes(brokenSizes);
// ✗ Error: Unreachable sizes entry ("(min-width: 1024px) 25vw") in "..."
```

### 5. Simulate Image Slot Widths for Performance Budgets & Unit Tests (`evaluateSizesAtViewport`)

Predict the exact CSS width a browser computes for a given viewport (e.g. mobile `375px`, tablet `768px`, desktop `1440px`) without spinning up a browser:

```ts
import { evaluateSizesAtViewport } from 'sizes-scanner';

const heroSizes = '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)';

evaluateSizesAtViewport(heroSizes, 375);  // → 343
evaluateSizesAtViewport(heroSizes, 1023); // → 991
evaluateSizesAtViewport(heroSizes, 1024); // → 460.8
evaluateSizesAtViewport(heroSizes, 1440); // → 560
```

## CLI Arguments & Options

```text
sizes-scanner <url...> [options]
sizes-scanner --sitemap <sitemap-url> [options]
```

At least one positional `<url>` or `--sitemap <url>` must be provided.

### Modes

| Option | Default | Description |
| --- | --- | --- |
| *(default)* | — | Suggests `sizes`, `widths`, and `maxWidth` for every visible image and exits with code `0`. |
| `--check` | `false` | Audits existing `sizes` attributes for drift (`> --tolerance`), unreachable/shadowed entries, invalid syntax, or `srcset` without `sizes`. Exits with code `1` if any issue is found. |

### Discovery

| Option | Default | Description |
| --- | --- | --- |
| `--crawl` | `false` | Follows same-origin internal HTML links (`<a href>`) discovered on scanned pages via breadth-first crawl. |
| `--sitemap <url>` | — | Fetches target URLs from a `sitemap.xml` (supports both `<urlset>` and recursive `<sitemapindex>`). Can be combined with positional URLs. |
| `--max-pages <n>` | `20` | Maximum total number of pages to scan when crawling or loading from a sitemap. |

### Measurement & Formatting

| Option | Default | Description |
| --- | --- | --- |
| `--min-viewport <px>` | `320` | Lowest viewport width (in CSS pixels) included in the sweep. Must be smaller than `--max-viewport`. |
| `--max-viewport <px>` | `1920` | Highest viewport width (in CSS pixels) included in the sweep. Also used as the upper bound for unbounded `vw`-based `widths`. |
| `--unit <px\|rem>` | `px` | Unit used for length values in suggested `sizes` expressions (`px` or `rem`). Breakpoint media queries remain in `px`. |
| `--root-font-size <px>` | `16` | Initial browser font size in px used to convert/resolve `rem` and `em` units (per WHATWG HTML `<source-size-value>` and W3C Media Queries specs). |
| `--tolerance <px>` | `1` | Maximum allowed difference (in CSS pixels) between rendered image width and `sizes` evaluation in `--check` mode, and upper bound for linear segment fitting. |
| `--densities <list>` | `1,2` | Comma-separated device pixel ratios (e.g. `1,2,3`) used when deriving `srcset` `widths`. |
| `--selector <css>` | `img` | CSS selector specifying which image elements to measure (e.g. `main img` or `.hero`). |
| `--require-auto-fallback` | `false` | Report a missing fallback after `auto` on lazy-loaded images. Existing fallbacks are always audited. |
| `--require-srcset` | `false` | Report images without a nonempty `srcset` on the image or a `<source>` inside its `<picture>`. With `--check`, these findings cause exit code `1`. |

For example, `sizes="auto, (min-width: 600px) 600px, 100vw"` uses the values after `auto` as a fallback when the browser cannot use automatic sizing. Existing fallbacks are checked against the measured layout. With `--require-auto-fallback`, an absent fallback is also reported. The suggested attribute retains `auto` and supplies an explicit alternative. `auto` on an image without `loading="lazy"` is invalid regardless of this flag.

When checking a lazy `auto` image, `suggestedSizes` contains the complete `auto, ...` value. Pass only its explicit fallback to `deriveWidthsFromSizes` or `deriveMaxWidthFromSizes`: those functions derive widths from explicit sizes and cannot evaluate `auto` without a rendered image.

Images without a nonempty `srcset` produce a non-failing warning by default (also available in the JSON report's `warnings` array). `--require-srcset` turns this warning into an issue, causing `--check` and the Playwright matcher to fail. It also reports SVGs and small images where variants might not be useful. Use `--selector` to limit the check to relevant images. The check only detects a nonempty `srcset`; it does not verify the number or suitability of its candidates. `--quiet` only shows issues, not warnings.

### Output & General

| Option | Default | Description |
| --- | --- | --- |
| `--json` | `false` | Prints the full machine-readable `ScanReport` JSON to stdout instead of the formatted terminal report. |
| `--quiet` | `false` | Suppresses pages/images without issues in terminal output (useful together with `--check`). |
| `-h, --help` | `false` | Prints CLI help text and exits with code `0`. |
| `-v, --version` | `false` | Prints the package version and exits with code `0`. |

### Exit Codes

- `0`: Scan succeeded (and no audit issues found in `--check` mode).
- `1`: Invalid arguments, network/runtime error, or at least one image audit issue found in `--check` mode.

## Playwright & Library Options (`ScanPageOptions`)

Passed to `scanPage(page, options)` or `expect(page).toHaveAccurateImageSizes(options)` (also inherited by `scanSite(options)`). `scanPage` automatically restores the page's original viewport size and removes all temporary DOM attributes/styles after scanning.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `minViewport` | `number` | `320` | Lowest viewport width in px to measure. |
| `maxViewport` | `number` | `1920` | Highest viewport width in px to measure. |
| `unit` | `'px' \| 'rem'` | `'px'` | Unit for generated `suggestedSizes` strings. |
| `rootFontSize` | `number` | `16` | Initial browser font size in px for resolving `rem` and `em`. |
| `tolerance` | `number` | `1` | Maximum allowed drift in px before an image fails audit. |
| `densities` | `readonly number[]` | `[1, 2]` | Device pixel ratios for `suggestedWidths`. |
| `selector` | `string` | `'img'` | CSS selector for images to scan on the page. |
| `requireAutoFallback` | `boolean` | `false` | Whether to require a fallback after `auto` on lazy-loaded images. Existing fallbacks are always audited. Auto sizes without lazy loading are invalid regardless of this option. |
| `requireSrcset` | `boolean` | `false` | Report images without a nonempty `srcset` on the image or a `<source>` in its `<picture>`. |
| `extraViewports` | `readonly number[]` | `[]` | Additional viewport widths to always include in the measurement pass (e.g. narrow custom breakpoints `< 64px` or CSS framework screens). |

For example, use `await expect(page).toHaveAccurateImageSizes({ requireAutoFallback: true })` to require accurate fallbacks for lazy-loaded `auto` images in a Playwright test.

Use `await expect(page).toHaveAccurateImageSizes({ requireSrcset: true, selector: 'main img' })` to require `srcset` for selected images. Findings include suggested `sizes` and candidate widths.

## Programmatic Library API

All utilities are exported from `sizes-scanner` (and `sizesMatchers` additionally from `sizes-scanner/playwright`):

- `scanSite(options)` — Launch headless Chromium, optionally crawl or fetch a sitemap, and return a `ScanReport`.
- `scanPage(page, options?)` — Scan an already-loaded Playwright `Page` and return a `ScannedPage`.
- `fitSizesFromSamples(samples, options?)` — Fit a minimal piecewise-linear `sizes` string to `(viewport, width)` samples.
- `deriveMaxWidthFromSizes(sizes, options?)` — Compute the maximum rendered 1x CSS pixel width from a `sizes` string.
- `deriveWidthsFromSizes(sizes, options?)` — Derive a sorted `srcset` `widths` array from a `sizes` string.
- `evaluateSizesAtViewport(sizes, viewportWidth, options?)` — Evaluate the predicted CSS width at a single viewport width.
- `deriveViewportBoundariesFromSizes(sizes, options?)` — Extract both sides (`bp - 1`, `bp`) of all media query boundaries.
- `findUnreachableSizeEntries(sizes, options?)` — Return shadowed or unsatisfiable entries in a `sizes` string.

## Development

```bash
pnpm test        # Unit + Playwright integration tests
pnpm check       # TypeScript strict type-checking
pnpm build       # Compile ESM + declarations to dist/
```
