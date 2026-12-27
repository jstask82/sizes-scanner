# sizes-scanner

Playwright CLI tool and TypeScript library that measures images across viewports, detects layout breakpoints through adaptive sampling, and suggests an HTML `sizes` attribute and candidate widths for `srcset`. Run it with `--check` to fail CI on image audit issues.

[Try the interactive playground](https://jstask82.github.io/sizes-scanner/playground/) to see how the scanner catches inaccurate `sizes` attributes and suggests `srcset` widths for each image.

Writing and maintaining `sizes` attributes by hand is notoriously error-prone: forget to divide grid gaps by the column count, tweak a container's padding, or order `min-width` queries backwards, and browsers silently download images that are either blurry or twice as large as needed.

Example CLI output (requires `playwright` and Chromium alongside `sizes-scanner` — see [Quick Start](#quick-start)):

```text
$ npx sizes-scanner http://localhost:4321/gallery --check

http://localhost:4321/gallery (6 images, 86 viewports)

  [1] "Hero"  OK
    current:   sizes="(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)"
    suggested: sizes="(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)"
    widths:    [288, 435, 560, 657, 870, 1120, 1314, 1984] (max 1x: 992px, fit err: 0.01px)

  [2] "Gallery thumbnail"  DRIFT
    current:   sizes="(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 160px), calc(100vw - 48px)"
    suggested: sizes="(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 40px), (min-width: 768px) calc((100vw - 128px) / 3), (min-width: 640px) calc(50vw - 48px), calc(100vw - 40px)"
    widths:    [216, 296, 336, 432, 592, 600, 820, 1200] (max 1x: 600px, fit err: 0.01px)
    ✗ Max drift 120.0px at 1024px viewport (rendered 216.0px vs sizes 96.0px)
```

## Features

- **Adaptive Breakpoint Discovery**: Sweeps viewports (`320px..1920px` by default) and refines detected layout transitions, including `clamp()` and container `max-width` knees. Narrow changes between sampled viewports can be missed; use `extraViewports` for known breakpoints within `minViewport..maxViewport`, or adjust `minViewport`/`maxViewport` to scan outside that range.
- **Clean Piecewise-Linear `sizes` Synthesis**: Fits globally minimal linear segments and snaps to readable CSS expressions (`560px`, `45vw`, `calc(100vw - 32px)`, `calc((100vw - 128px) / 3)`). Supports `--unit px` (default) and `--unit rem`.
- **Responsive `widths` & `maxWidth` Derivation**: Derive compact `1x`/`2x` `srcset` width arrays and exact maximum 1x pixel widths directly from `sizes` as a single source of truth.
- **CI Audit Mode (`--check`) & Playwright Matcher**: Validate existing `sizes` attributes against real browser layouts using `@csstools/*` parsers, catch shadowed/unreachable media queries, and fail CI on drift.
- **Multi-Page Discovery**: Scan explicit URLs, crawl same-origin links (`--crawl`), or load routes from a `sitemap.xml` / sitemap index (`--sitemap`).
- **Scrollbar-Independent**: Suppresses scrollbar gutters during measurement so results are deterministic across different operating system scrollbar preferences.

## Quick Start

Requires Node.js 22.12 or later.

### Install in a project

For build-time and unit-test utilities (`deriveWidthsFromSizes`, `deriveMaxWidthFromSizes`, `evaluateSizesAtViewport`, etc.), install only `sizes-scanner` — `playwright` is an optional peer dependency and not required:

```bash
npm install --save-dev sizes-scanner
```

For the CLI (`npx sizes-scanner <url>`) or `scanSite()`, also install `playwright` and its Chromium browser:

```bash
npm install --save-dev sizes-scanner playwright
npx playwright install chromium

# Scan a running site and fail if issues are found
npx sizes-scanner http://localhost:4321 --check
```

For a Playwright test suite, install `@playwright/test` and use `sizesMatchers` from `sizes-scanner/playwright` as shown below. The site to scan must be running and reachable when the command or test runs.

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

Often the largest rendered width isn't on desktop at all: for `(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)`, the image approaches `992px` just below the `1024px` breakpoint. Fractional viewport widths can occur, so the derived integer width rounds that limit up to `992px`. Derive both the max 1x width and `srcset` widths directly from `sizes`:

```ts
import { getImage } from 'astro:assets';
import { deriveMaxWidthFromSizes, deriveWidthsFromSizes } from 'sizes-scanner';
import heroImage from '@/assets/hero.webp';

// Single source of truth
const heroSizes = '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)';

// Evaluates every breakpoint interval in first-match order → 992
const heroMaxWidth = deriveMaxWidthFromSizes(heroSizes);

// Derives compact 1x/2x srcset widths → [288, 435, 560, 657, 870, 1120, 1314, 1984]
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

Manually maintaining `widths={[...]}` arrays next to `sizes` either creates unused oversized variants (slowing down builds and bloating image caches) or leaves large gaps between sizes. `deriveWidthsFromSizes` analyzes every breakpoint range for `1x` and `2x` (or custom DPRs), coalesces nearby candidates upward and inserts intermediate widths within variable layout ranges:

For a fixed rendered width, the selected densities determine the candidates directly: `28px` at the default `1x` and `2x` produces `[28, 56]`, without an extra width between them. For a viewport-dependent width such as `calc(100vw - 64px)`, the function adds intermediate widths within the range reached between the configured minimum and maximum viewports.

For example, `(min-width: 800px) 300px, 50vw` combines a fixed width of `300px` with a variable width below `800px`. The fixed width contributes `300px` and `600px` candidates at `1x` and `2x`; the variable range can contribute additional candidates between them. Separate fixed widths do not create intermediate candidates between each other.

For `calc()`, `min()`, `max()`, `clamp()`, and `abs()` expressions with piecewise-linear branches, the derivation also checks intersections inside each viewport range. `deriveMaxWidthFromSizes` and `deriveWidthsFromSizes` throw an error identifying the expression when a viewport-dependent function or operation cannot be analyzed reliably, such as `round(100vw, 10px)` or a product of two viewport-dependent values. Viewport-independent math functions can still be resolved as constants. Viewport-dependent media query thresholds also require piecewise-linear expressions.

```ts
import { deriveWidthsFromSizes } from 'sizes-scanner';

const cardSizes =
  '(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 40px), (min-width: 768px) calc((100vw - 128px) / 3), (min-width: 640px) calc(50vw - 48px), calc(100vw - 40px)';

deriveWidthsFromSizes(cardSizes);
// → [216, 296, 336, 432, 592, 600, 820, 1200]

// Include 3x DPR for high-density mobile screens
deriveWidthsFromSizes('(min-width: 640px) 320px, calc(100vw - 40px)', {
  densities: [1, 2, 3],
});
// → [320, 410, 640, 960, 1230, 1800]
```

### 3. Catch CSS / `sizes` Drift Automatically in Playwright CI (`sizesMatchers`)

When a designer tweaks grid columns, container `max-width`, or mobile padding (`px-5` → `px-6`), CSS updates immediately while `sizes` silently drifts. Plug `sizesMatchers` into `@playwright/test` to verify every route against real rendered widths — and get copy-pasteable `sizes` & `widths` suggestions whenever a test fails:

```ts
import { expect as baseExpect, test } from '@playwright/test';
import { sizesMatchers } from 'sizes-scanner/playwright';

const expect = baseExpect.extend(sizesMatchers);

test('image sizes match rendered layout on /gallery', async ({ page }) => {
  await page.goto('/gallery', { waitUntil: 'load' });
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
  await page.goto('/gallery', { waitUntil: 'load' });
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

Evaluate a width-based `sizes` expression at a given viewport in CSS pixels. The evaluator resolves width conditions and lengths such as `px`, `vw`, `rem`, and `calc()` without launching a browser.

```ts
import { evaluateSizesAtViewport } from 'sizes-scanner';

const heroSizes = '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)';

evaluateSizesAtViewport(heroSizes, 375);  // → 343
evaluateSizesAtViewport(heroSizes, 1023); // → 991
evaluateSizesAtViewport(heroSizes, 1024); // → 460.8
evaluateSizesAtViewport(heroSizes, 1440); // → 560
```

#### When `sizes` depends on orientation

Consider `sizes="(orientation: landscape) 50vw, 100vw"`. At a viewport width of 800 CSS pixels, the browser uses a 400px slot in landscape and an 800px slot in portrait. During a scan, `--check` and the Playwright matcher ask the browser which orientation matches at each measurement. The standalone `evaluateSizesAtViewport` function receives only the width, so it takes the first rule that could match and returns 400.

When passed the same attribute, `deriveWidthsFromSizes` considers both possible slot widths. At that viewport alone, with 1× and 2× densities, it returns `[400, 800, 1600]`. With `maxViewport: 800`, `deriveMaxWidthFromSizes` returns `800`. Extra candidates can add build time and storage if you generate those files. For a given display, the browser selects one image from the `srcset`. [How browsers select a responsive image](https://html.spec.whatwg.org/multipage/images.html#viewport-based-selection)

The scanner derives its own width suggestions from the layout it measures. It varies the viewport width at a fixed height, so its suggestions reflect the orientations reached during that scan.

Image attributes are read when an image is first discovered during a scan. If JavaScript changes an existing image's `sizes`, `srcset`, or `<picture>` sources while the viewport sweep is running, the audit continues to use the attributes read earlier. To check a different application state, trigger the change in Playwright and run `scanPage` or the matcher again.

## CLI Arguments & Options

```text
sizes-scanner <url...> [options]
sizes-scanner --sitemap <sitemap-url> [options]
```

At least one positional `<url>` or `--sitemap <url>` must be provided.

### Modes

| Option | Default | Description |
| --- | --- | --- |
| *(default)* | — | Prints suggestions and audit findings for each selected image with a positive measured width. A successful scan exits with code `0` even when it finds issues. |
| `--check` | `false` | Exits with code `1` on any audit issue, including drift above tolerance, unreachable entries, invalid `sizes`, `srcset` without `sizes`, and violations of enabled requirements. |

### Discovery

| Option | Default | Description |
| --- | --- | --- |
| `--crawl` | `false` | Follows same-origin internal HTML links (`<a href>`) discovered on scanned pages via breadth-first crawl. |
| `--sitemap <url>` | — | Fetches target URLs from a `sitemap.xml` (supports both `<urlset>` and recursive `<sitemapindex>`). Can be combined with positional URLs. |
| `--max-pages <n>` | `20` with `--crawl`, unlimited otherwise | Maximum total number of pages to scan across positional URLs, sitemap entries, and crawled links combined. When more pages are discovered than the limit allows, the report notes that additional pages were skipped. |

### Measurement & Formatting

| Option | Default | Description |
| --- | --- | --- |
| `--min-viewport <px>` | `320` | Lowest viewport width (in CSS pixels) included in the sweep. Must be smaller than `--max-viewport`. |
| `--max-viewport <px>` | `1920` | Highest viewport width (in CSS pixels) included in the sweep. Also used as the upper bound for unbounded `vw`-based `widths`. |
| `--unit <px\|rem>` | `px` | Unit used for length values in suggested `sizes` expressions (`px` or `rem`). Breakpoint media queries remain in `px`. |
| `--root-font-size <px>` | `16` | Initial browser font size in px used to convert/resolve `rem` and `em` units (per WHATWG HTML `<source-size-value>` and W3C Media Queries specs). |
| `--tolerance <px>` | `1` | Maximum allowed drift in CSS pixels for the declared `sizes`. Suggested `sizes` use the smaller of this tolerance and 1 CSS pixel at each measured viewport. |
| `--densities <list>` | `1,2` | Comma-separated device pixel ratios (e.g. `1,2,3`) used when deriving `srcset` `widths`. |
| `--selector <css>` | `img` | CSS selector specifying which image elements to measure (e.g. `main img` or `.hero`). |
| `--require-auto-fallback` | `false` | Report a missing fallback after `auto` on lazy-loaded images. Existing fallbacks are always audited. |
| `--require-srcset` | `false` | Report images without a nonempty `srcset` on the image or a `<source>` inside its `<picture>`. With `--check`, these findings cause exit code `1`. |
| `--picture-format-order <list>` | `image/heic,image/avif,image/webp` | Preferred MIME type order for picture sources with the same media condition. A different order produces a non-failing warning. |
| `--no-picture-format-order` | `false` | Disable picture format order warnings. |

For example, `sizes="auto, (min-width: 600px) 600px, 100vw"` uses the values after `auto` as a fallback when the browser cannot use automatic sizing. Existing fallbacks are checked against the measured layout. With `--require-auto-fallback`, an absent fallback is also reported. The suggested attribute retains `auto` and supplies an explicit alternative. `auto` on an image without `loading="lazy"` is invalid regardless of this flag.

When checking a lazy `auto` image, `suggestedSizes` contains the complete `auto, ...` value. Pass only its explicit fallback to `deriveWidthsFromSizes` or `deriveMaxWidthFromSizes`: those functions derive widths from explicit sizes and cannot evaluate `auto` without a rendered image.

Images without a nonempty `srcset` produce a non-failing warning in `pages[].images[].warnings`. Enable `--require-srcset` in the CLI or `requireSrcset: true` in the Playwright matcher to treat it as an issue. This presence check also covers SVGs and small images. Use `--selector` to limit it to relevant images. A `srcset` on a `<picture>` source counts toward this check.

For `<picture>`, the browser's media and format support determine which source's effective `sizes` is compared at each viewport. The `<img>` value is used when a source has no `sizes`. The scan uses the supplied browser, or Playwright's Chromium for the CLI, so format support may differ in other browsers. A warning reports different effective `sizes` values among width-based sources with the same media condition. A separate warning checks their configured format order. The order is a preference, not a comparison of file size or image quality. Media conditions and sizes values are compared as text after whitespace normalization.

### Output & General

| Option | Default | Description |
| --- | --- | --- |
| `--json` | `false` | Prints the full machine-readable `ScanReport` JSON to stdout instead of the formatted terminal report. |
| `--quiet` | `false` | Prints the summary and only images with audit issues. Their warnings remain visible. Applies to terminal output only. |
| `-h, --help` | `false` | Prints CLI help text and exits with code `0`. |
| `-v, --version` | `false` | Prints the package version and exits with code `0`. |

### Exit Codes

- `0`: Scan succeeded (and no audit issues found in `--check` mode).
- `1`: Invalid arguments, network/runtime error, or at least one image audit issue found in `--check` mode.

## Playwright & Library Options (`ScanPageOptions`)

Pass these options to `scanPage(page, options)`, `expect(page).toHaveAccurateImageSizes(options)`, or `scanSite(options)`.

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `minViewport` | `number` | `320` | Lowest viewport width in px to measure. |
| `maxViewport` | `number` | `1920` | Highest viewport width in px to measure. Also caps unbounded `vw`-based `widths`. |
| `unit` | `'px' \| 'rem'` | `'px'` | Unit for generated `suggestedSizes` strings. |
| `rootFontSize` | `number` | `16` | Initial browser font size in px for resolving `rem` and `em`. |
| `tolerance` | `number` | `1` | Maximum allowed audit drift in CSS pixels. Suggested `sizes` use the smaller of this tolerance and 1 CSS pixel at each measured viewport. |
| `densities` | `readonly number[]` | `[1, 2]` | Device pixel ratios for `suggestedWidths`. |
| `selector` | `string` | `'img'` | CSS selector for images to scan on the page. |
| `requireAutoFallback` | `boolean` | `false` | Whether to require a fallback after `auto` on lazy-loaded images. Existing fallbacks are always audited. Auto sizes without lazy loading are invalid regardless of this option. |
| `requireSrcset` | `boolean` | `false` | Report images without a nonempty `srcset` on the image or a `<source>` in its `<picture>`. |
| `extraViewports` | `readonly number[]` | `[]` | Additional widths within `minViewport..maxViewport` to measure (values outside that range are ignored), for example on either side of a custom breakpoint. Adjust `minViewport`/`maxViewport` to scan outside the default range. |
| `pictureFormatOrder` | `readonly string[] \| false` | `['image/heic', 'image/avif', 'image/webp']` | Preferred picture source MIME type order. Set to `false` to disable order warnings. |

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
pnpm dev:web     # Develop the Astro site
pnpm check:web   # Type-check the Astro site
pnpm build:web   # Build the Astro site
pnpm generate:og # Build the Astro site and regenerate og-image.png
pnpm test:web    # Build the Astro site and run its browser tests
```
