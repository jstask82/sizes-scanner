import { chromium, type Browser, type Page } from 'playwright';
import { fetchSitemapUrls, filterSameOriginLinks, normalizePageUrl } from './crawl.js';
import {
  findRefinementMidpoints,
  fitSizesFromSamples,
  type FittedSegment,
  type WidthSample,
} from './fitSizes.js';
import {
  deriveMaxWidthFromSizes,
  deriveViewportBoundariesFromSizes,
  deriveWidthsFromSizes,
  evaluateSizesAtViewport,
  findUnreachableSizeEntries,
  type SizeUnit,
} from './sizes.js';

/** Minimal Playwright `Page` surface required by {@link scanPage}. */
export type PlaywrightPage = Pick<Page, 'url' | 'viewportSize' | 'setViewportSize' | 'evaluate'>;

/** Configuration options for scanning a single Playwright page via {@link scanPage} or {@link sizesMatchers.toHaveAccurateImageSizes}. */
export interface ScanPageOptions {
  /** Lowest viewport width in CSS pixels included in the sweep. Defaults to `320`. */
  readonly minViewport?: number;
  /** Highest viewport width in CSS pixels included in the sweep. Also caps unbounded `vw` widths. Defaults to `1920`. */
  readonly maxViewport?: number;
  /** Length unit used in generated `suggestedSizes` expressions (`'px'` or `'rem'`). Defaults to `'px'`. */
  readonly unit?: SizeUnit;
  /** Initial browser font size in px used to convert/resolve `rem` and `em` units. Defaults to `16`. */
  readonly rootFontSize?: number;
  /** Maximum allowed difference in CSS pixels between rendered width and `sizes` evaluation before reporting drift. Defaults to `1`. */
  readonly tolerance?: number;
  /** Device pixel ratios used when deriving responsive `suggestedWidths`. Defaults to `[1, 2]`. */
  readonly densities?: readonly number[];
  /** CSS selector specifying which image elements to measure on the page. Defaults to `'img'`. */
  readonly selector?: string;
  /** Whether to audit images using `sizes="auto"` instead of skipping them. Defaults to `false`. */
  readonly includeLazyAuto?: boolean;
  /** Additional viewport widths in px to always include in the measurement pass (e.g. CSS framework breakpoints). Defaults to `[]`. */
  readonly extraViewports?: readonly number[];
}

/** Configuration options for multi-page site scans via {@link scanSite}. */
export interface ScanOptions extends ScanPageOptions {
  /** One or more starting HTTP(S) URLs to scan. */
  readonly urls: readonly string[];
  /** Follow same-origin internal `<a href>` links discovered on scanned pages. Defaults to `false`. */
  readonly crawl?: boolean;
  /** Optional `sitemap.xml` (or `<sitemapindex>`) URL to load additional routes from. */
  readonly sitemap?: string | undefined;
  /** Maximum total number of pages to scan across explicit URLs, crawled links, and sitemaps. Defaults to `20`. */
  readonly maxPages?: number;
}

/** Audit classification for an existing image's `sizes` attribute. */
export type ImageAuditStatus =
  | 'ok'
  | 'drift'
  | 'unreachable'
  | 'invalid'
  | 'missing'
  | 'auto'
  | 'no-sizes';

/** Worst observed difference between rendered image width and predicted `sizes` width at a viewport. */
export interface DriftSample {
  /** Viewport width in CSS pixels where the drift occurred. */
  readonly viewport: number;
  /** Measured `getBoundingClientRect().width` in CSS pixels. */
  readonly renderedWidth: number;
  /** Predicted width evaluated from the image's `sizes` attribute in CSS pixels. */
  readonly predictedWidth: number;
  /** Absolute difference `|renderedWidth - predictedWidth|` in CSS pixels. */
  readonly diff: number;
}

/** Audit result for a single scanned image's existing `sizes` attribute. */
export interface ImageAuditResult {
  /** Summary status of the image's existing `sizes` attribute. */
  readonly status: ImageAuditStatus;
  /** Human-readable audit issues (empty when passing). */
  readonly issues: readonly string[];
  /** Largest absolute drift in px across all measured viewports, if `sizes` was evaluated. */
  readonly maxDrift: number | undefined;
  /** Sample details for the viewport with the largest drift, if `sizes` was evaluated. */
  readonly worstDrift: DriftSample | undefined;
  /** Shadowed or unsatisfiable entries found in the existing `sizes` attribute. */
  readonly unreachableEntries: readonly string[];
}

/** Measurement, synthesized `sizes`/`widths`, and audit result for a single visible image. */
export interface ScannedImage {
  /** Unique CSS path selector for the image element. */
  readonly selector: string;
  /** `src` attribute value of the `<img>` element. */
  readonly src: string;
  /** `alt` attribute value of the `<img>` element. */
  readonly alt: string;
  /** `loading` attribute value (e.g. `'eager'`, `'lazy'`, or `null`). */
  readonly loading: string | null;
  /** Whether the `<img>` (or an enclosing `<picture>` `<source>`) defines a `srcset`. */
  readonly hasSrcset: boolean;
  /** Existing `sizes` attribute value on the `<img>`, or `null` if absent. */
  readonly currentSizes: string | null;
  /** Synthesized `sizes` attribute string fitted to the measured layout curve. */
  readonly suggestedSizes: string;
  /** Maximum 1x rendered CSS pixel width derived from `suggestedSizes`. */
  readonly suggestedMaxWidth: number;
  /** Sorted responsive `srcset` widths derived from `suggestedSizes` and `densities`. */
  readonly suggestedWidths: readonly number[];
  /** Largest absolute fitting error in px between `suggestedSizes` and measured widths. */
  readonly fitMaxError: number;
  /** Fitted piecewise-linear viewport segments backing `suggestedSizes`. */
  readonly segments: readonly FittedSegment[];
  /** Audit result comparing `currentSizes` against the measured widths. */
  readonly audit: ImageAuditResult;
}

/** Scan results for a single web page. */
export interface ScannedPage {
  /** Final URL of the scanned page. */
  readonly url: string;
  /** Sorted list of all viewport widths measured (coarse pass + binary-search refinements). */
  readonly measuredViewports: readonly number[];
  /** Results for every visible image found on the page. */
  readonly images: readonly ScannedImage[];
}

/** Aggregate counts across all scanned pages. */
export interface ScanSummary {
  /** Total number of pages scanned. */
  readonly pagesScanned: number;
  /** Total number of visible images analyzed. */
  readonly imagesScanned: number;
  /** Total number of audit issues across all images. */
  readonly issuesCount: number;
  /** Number of images that reported at least one audit issue. */
  readonly imagesWithIssues: number;
}

/** Full report returned by {@link scanSite}. */
export interface ScanReport {
  /** Resolved scan options used to produce this report. */
  readonly options: {
    readonly minViewport: number;
    readonly maxViewport: number;
    readonly unit: SizeUnit;
    readonly rootFontSize: number;
    readonly tolerance: number;
    readonly densities: readonly number[];
  };
  /** Per-page scan results in crawl order. */
  readonly pages: readonly ScannedPage[];
  /** Aggregate scan summary. */
  readonly summary: ScanSummary;
}

type RawDomImage = {
  readonly id: string;
  readonly selector: string;
  readonly src: string;
  readonly alt: string;
  readonly loading: string | null;
  readonly hasSrcset: boolean;
  readonly currentSizes: string | null;
};

type ResolvedPageConfig = {
  readonly minViewport: number;
  readonly maxViewport: number;
  readonly unit: SizeUnit;
  readonly rootFontSize: number;
  readonly tolerance: number;
  readonly densities: readonly number[];
  readonly selector: string;
  readonly includeLazyAuto: boolean;
  readonly extraViewports: readonly number[];
};

const HIDE_SCROLLBARS_CSS = `
  html {
    scrollbar-gutter: auto !important;
    scrollbar-width: none !important;
  }
  html::-webkit-scrollbar {
    display: none !important;
  }
`;

const COARSE_STEP_PX = 64;
const MAX_REFINEMENT_ROUNDS = 8;
const DEFAULT_VIEWPORT_HEIGHT = 900;

/**
 * Builds the initial sorted list of coarse viewport widths to probe before adaptive binary-search
 * breakpoint refinement.
 *
 * @param minViewport - Lowest viewport width in px.
 * @param maxViewport - Highest viewport width in px.
 * @param extraBoundaries - Additional viewport widths (e.g. from existing `sizes` attributes or narrow custom breakpoints).
 */
export const buildInitialViewports = (
  minViewport: number,
  maxViewport: number,
  extraBoundaries: readonly number[] = [],
): readonly number[] => {
  const stepCount = Math.floor((maxViewport - minViewport) / COARSE_STEP_PX);
  const gridPoints = Array.from({ length: stepCount + 1 }, (_, i) => minViewport + i * COARSE_STEP_PX);
  const clampedExtra = extraBoundaries.filter((bp) => bp >= minViewport && bp <= maxViewport);
  return [...new Set([minViewport, maxViewport, ...gridPoints, ...clampedExtra])].toSorted(
    (a, b) => a - b,
  );
};

const resolvePageConfig = (options: ScanPageOptions = {}): ResolvedPageConfig => ({
  minViewport: options.minViewport ?? 320,
  maxViewport: options.maxViewport ?? 1920,
  unit: options.unit ?? 'px',
  rootFontSize: options.rootFontSize ?? 16,
  tolerance: options.tolerance ?? 1,
  densities: options.densities ?? [1, 2],
  selector: options.selector ?? 'img',
  includeLazyAuto: options.includeLazyAuto ?? false,
  extraViewports: options.extraViewports ?? [],
});

const injectScrollbarStyle = async (page: PlaywrightPage): Promise<void> => {
  await page.evaluate((css: string) => {
    const existing = document.querySelector('style[data-sizes-scanner-style]');
    if (existing) return;
    const style = document.createElement('style');
    style.setAttribute('data-sizes-scanner-style', '');
    style.textContent = css;
    (document.head ?? document.documentElement).appendChild(style);
  }, HIDE_SCROLLBARS_CSS);
};

const cleanupDomArtifacts = async (page: PlaywrightPage): Promise<void> => {
  await page.evaluate(() => {
    document.querySelector('style[data-sizes-scanner-style]')?.remove();
    Array.from(document.querySelectorAll('[data-sizes-scanner-id]')).forEach((el) =>
      el.removeAttribute('data-sizes-scanner-id'),
    );
  });
};

const tagPageImages = async (
  page: PlaywrightPage,
  selector: string,
): Promise<{ readonly images: readonly RawDomImage[]; readonly links: readonly string[] }> =>
  page.evaluate((imgSelector: string) => {
    const buildCssPath = (el: Element): string => {
      const id = el.getAttribute('id');
      if (id) return `#${id}`;
      const tag = el.tagName.toLowerCase();
      const parent = el.parentElement;
      if (!parent || tag === 'body' || tag === 'html') return tag;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === el.tagName);
      const index = siblings.indexOf(el) + 1;
      const part = siblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag;
      return `${buildCssPath(parent)} > ${part}`;
    };

    const images = Array.from(document.querySelectorAll(imgSelector)).map((node, index) => {
      const id = String(index);
      node.setAttribute('data-sizes-scanner-id', id);
      const picture = node.closest('picture');
      const hasPictureSourceSrcset = picture
        ? Array.from(picture.querySelectorAll('source')).some((s) =>
            Boolean(s.getAttribute('srcset')),
          )
        : false;
      return {
        id,
        selector: buildCssPath(node),
        src: node.getAttribute('src') ?? '',
        alt: node.getAttribute('alt') ?? '',
        loading: node.getAttribute('loading'),
        hasSrcset: Boolean(node.getAttribute('srcset')) || hasPictureSourceSrcset,
        currentSizes: node.getAttribute('sizes'),
      };
    });

    const links = Array.from(document.querySelectorAll('a[href]'))
      .map((a) => a.getAttribute('href') ?? '')
      .filter(Boolean);

    return { images, links };
  }, selector);

const measureWidthsAtViewport = async (
  page: PlaywrightPage,
  viewport: number,
  viewportHeight: number,
): Promise<ReadonlyMap<string, number>> => {
  await page.setViewportSize({ width: viewport, height: viewportHeight });
  const entries = await page.evaluate((): readonly (readonly [string, number])[] =>
    Array.from(document.querySelectorAll('[data-sizes-scanner-id]')).map((el) => [
      el.getAttribute('data-sizes-scanner-id') ?? '',
      el.getBoundingClientRect().width,
    ]),
  );
  return new Map(entries);
};

const mergeMeasurements = (
  existing: ReadonlyMap<string, readonly WidthSample[]>,
  viewport: number,
  measured: ReadonlyMap<string, number>,
): ReadonlyMap<string, readonly WidthSample[]> =>
  new Map(
    [...existing.entries()].map(([id, samples]) => {
      const width = measured.get(id) ?? 0;
      const updated = [...samples, { viewport, width }].toSorted((a, b) => a.viewport - b.viewport);
      return [id, updated] as const;
    }),
  );

const measureViewportsSequentially = (
  page: PlaywrightPage,
  viewports: readonly number[],
  viewportHeight: number,
  initialSamples: ReadonlyMap<string, readonly WidthSample[]>,
): Promise<ReadonlyMap<string, readonly WidthSample[]>> =>
  viewports.reduce<Promise<ReadonlyMap<string, readonly WidthSample[]>>>(
    async (accPromise, viewport) => {
      const acc = await accPromise;
      const measured = await measureWidthsAtViewport(page, viewport, viewportHeight);
      return mergeMeasurements(acc, viewport, measured);
    },
    Promise.resolve(initialSamples),
  );

const refineBreakpoints = async (
  page: PlaywrightPage,
  samplesById: ReadonlyMap<string, readonly WidthSample[]>,
  measuredViewports: ReadonlySet<number>,
  viewportHeight: number,
  tolerance: number,
  round = 0,
): Promise<{
  readonly samplesById: ReadonlyMap<string, readonly WidthSample[]>;
  readonly measuredViewports: ReadonlySet<number>;
}> => {
  if (round >= MAX_REFINEMENT_ROUNDS) {
    return { samplesById, measuredViewports };
  }

  const nextMidpoints = [
    ...new Set(
      [...samplesById.values()]
        .flatMap((samples) => findRefinementMidpoints(samples, tolerance))
        .filter((vp) => !measuredViewports.has(vp)),
    ),
  ].toSorted((a, b) => a - b);

  if (nextMidpoints.length === 0) {
    return { samplesById, measuredViewports };
  }

  const nextSamples = await measureViewportsSequentially(
    page,
    nextMidpoints,
    viewportHeight,
    samplesById,
  );
  const nextMeasured = new Set([...measuredViewports, ...nextMidpoints]);
  return refineBreakpoints(page, nextSamples, nextMeasured, viewportHeight, tolerance, round + 1);
};

const auditExistingSizes = (
  image: RawDomImage,
  visibleSamples: readonly WidthSample[],
  {
    rootFontSize,
    tolerance,
    includeLazyAuto,
  }: { readonly rootFontSize: number; readonly tolerance: number; readonly includeLazyAuto: boolean },
): ImageAuditResult => {
  const { currentSizes, hasSrcset } = image;
  if (!currentSizes || currentSizes.trim() === '') {
    return hasSrcset
      ? {
          status: 'missing',
          issues: ['Image has srcset without a sizes attribute'],
          maxDrift: undefined,
          worstDrift: undefined,
          unreachableEntries: [],
        }
      : {
          status: 'no-sizes',
          issues: [],
          maxDrift: undefined,
          worstDrift: undefined,
          unreachableEntries: [],
        };
  }

  if (currentSizes.trim().toLowerCase() === 'auto' && !includeLazyAuto) {
    return {
      status: 'auto',
      issues: [],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  try {
    const unreachableEntries = findUnreachableSizeEntries(currentSizes, { rootFontSize });
    const unreachableIssues =
      unreachableEntries.length > 0
        ? [`Unreachable sizes entries: ${unreachableEntries.join(', ')}`]
        : [];

    const worstDrift = visibleSamples.reduce<DriftSample | undefined>((worst, { viewport, width }) => {
      const predictedWidth = evaluateSizesAtViewport(currentSizes, viewport, { rootFontSize });
      const diff = Math.abs(width - predictedWidth);
      if (!worst || diff > worst.diff) {
        return { viewport, renderedWidth: width, predictedWidth, diff };
      }
      return worst;
    }, undefined);

    const maxDrift = worstDrift?.diff;
    const driftIssues =
      worstDrift && worstDrift.diff > tolerance
        ? [
            `Max drift ${worstDrift.diff.toFixed(1)}px at ${worstDrift.viewport}px viewport (rendered ${worstDrift.renderedWidth.toFixed(1)}px vs sizes ${worstDrift.predictedWidth.toFixed(1)}px)`,
          ]
        : [];

    const issues = [...unreachableIssues, ...driftIssues];
    const status: ImageAuditStatus =
      unreachableIssues.length > 0 ? 'unreachable' : driftIssues.length > 0 ? 'drift' : 'ok';

    return { status, issues, maxDrift, worstDrift, unreachableEntries };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'invalid',
      issues: [`Invalid sizes attribute: ${message}`],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }
};

const extractExistingBoundaries = (
  images: readonly RawDomImage[],
  rootFontSize: number,
): readonly number[] =>
  images.flatMap(({ currentSizes }) => {
    if (!currentSizes || currentSizes.trim().toLowerCase() === 'auto') return [];
    try {
      return deriveViewportBoundariesFromSizes(currentSizes, { rootFontSize });
    } catch {
      return [];
    }
  });

const scanLoadedPage = async (
  page: PlaywrightPage,
  config: ResolvedPageConfig,
): Promise<{ readonly scannedPage: ScannedPage; readonly discoveredLinks: readonly string[] }> => {
  const originalViewport = page.viewportSize();
  const viewportHeight = originalViewport?.height ?? DEFAULT_VIEWPORT_HEIGHT;

  await injectScrollbarStyle(page);
  try {
    const { images: rawImages, links } = await tagPageImages(page, config.selector);
    const existingBoundaries = extractExistingBoundaries(rawImages, config.rootFontSize);
    const initialViewports = buildInitialViewports(config.minViewport, config.maxViewport, [
      ...config.extraViewports,
      ...existingBoundaries,
    ]);

    const emptySamples = new Map<string, readonly WidthSample[]>(
      rawImages.map((img) => [img.id, []]),
    );
    const coarseSamples = await measureViewportsSequentially(
      page,
      initialViewports,
      viewportHeight,
      emptySamples,
    );
    const { samplesById, measuredViewports } = await refineBreakpoints(
      page,
      coarseSamples,
      new Set(initialViewports),
      viewportHeight,
      0.15,
    );

    const images = rawImages.flatMap((rawImage): readonly ScannedImage[] => {
      const allSamples = samplesById.get(rawImage.id) ?? [];
      const visibleSamples = allSamples.filter((sample) => sample.width > 0);
      if (visibleSamples.length === 0) return [];

      const fit = fitSizesFromSamples(visibleSamples, {
        unit: config.unit,
        rootFontSize: config.rootFontSize,
        tolerance: Math.min(config.tolerance, 1.5),
      });

      const suggestedMaxWidth = deriveMaxWidthFromSizes(fit.sizes, {
        rootFontSize: config.rootFontSize,
        maxViewport: config.maxViewport,
      });

      const suggestedWidths = deriveWidthsFromSizes(fit.sizes, {
        rootFontSize: config.rootFontSize,
        minViewport: config.minViewport,
        maxViewport: config.maxViewport,
        densities: config.densities,
      });

      const audit = auditExistingSizes(rawImage, visibleSamples, {
        rootFontSize: config.rootFontSize,
        tolerance: config.tolerance,
        includeLazyAuto: config.includeLazyAuto,
      });

      return [
        {
          selector: rawImage.selector,
          src: rawImage.src,
          alt: rawImage.alt,
          loading: rawImage.loading,
          hasSrcset: rawImage.hasSrcset,
          currentSizes: rawImage.currentSizes,
          suggestedSizes: fit.sizes,
          suggestedMaxWidth,
          suggestedWidths,
          fitMaxError: fit.maxError,
          segments: fit.segments,
          audit,
        },
      ];
    });

    const pageUrl = page.url();
    return {
      scannedPage: {
        url: pageUrl,
        measuredViewports: [...measuredViewports].toSorted((a, b) => a - b),
        images,
      },
      discoveredLinks: pageUrl.startsWith('http') ? filterSameOriginLinks(links, pageUrl) : [],
    };
  } finally {
    await cleanupDomArtifacts(page);
    if (originalViewport) {
      await page.setViewportSize(originalViewport);
    }
  }
};

/**
 * Scans an already-loaded Playwright `Page` across viewports, refines exact layout breakpoints,
 * suggests optimal `sizes` and `widths`, audits existing `sizes` attributes, and restores the
 * page's original viewport and DOM state afterwards.
 */
export const scanPage = async (
  page: PlaywrightPage,
  options: ScanPageOptions = {},
): Promise<ScannedPage> => {
  const { scannedPage } = await scanLoadedPage(page, resolvePageConfig(options));
  return scannedPage;
};

const scanUrlInBrowser = async (
  browser: Browser,
  url: string,
  config: ResolvedPageConfig,
): Promise<{ readonly scannedPage: ScannedPage; readonly discoveredLinks: readonly string[] }> => {
  const context = await browser.newContext({
    viewport: { width: config.maxViewport, height: DEFAULT_VIEWPORT_HEIGHT },
  });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'networkidle' });
    return await scanLoadedPage(page, config);
  } finally {
    await context.close();
  }
};

/**
 * Launches headless Chromium, scans one or more URLs (optionally crawling same-origin links and/or
 * loading routes from a sitemap), suggests `sizes`/`widths`, and audits existing `sizes` attributes.
 *
 * @param options - Site scan, discovery, measurement, and formatting options.
 */
export const scanSite = async (options: ScanOptions): Promise<ScanReport> => {
  const maxPages = options.maxPages ?? 20;
  const crawl = options.crawl ?? false;
  const pageConfig = resolvePageConfig(options);

  const sitemapUrls = options.sitemap ? await fetchSitemapUrls(options.sitemap, maxPages) : [];
  const normalizedInitial = [...options.urls, ...sitemapUrls]
    .map((url) => normalizePageUrl(url))
    .filter((url): url is string => url !== undefined);
  const initialQueue = [...new Set(normalizedInitial)].slice(0, maxPages);

  if (initialQueue.length === 0) {
    throw new Error('No valid HTTP(S) URLs to scan');
  }

  const browser = await chromium.launch({ headless: true });

  const processQueue = async (
    queue: readonly string[],
    visited: ReadonlySet<string>,
    pages: readonly ScannedPage[],
  ): Promise<readonly ScannedPage[]> => {
    const [nextUrl, ...restQueue] = queue;
    if (!nextUrl || pages.length >= maxPages) return pages;
    if (visited.has(nextUrl)) return processQueue(restQueue, visited, pages);

    const nextVisited = new Set([...visited, nextUrl]);
    const { scannedPage, discoveredLinks } = await scanUrlInBrowser(browser, nextUrl, pageConfig);

    const appendedQueue = crawl
      ? [
          ...restQueue,
          ...discoveredLinks.filter((link) => !nextVisited.has(link) && !restQueue.includes(link)),
        ]
      : restQueue;

    return processQueue(appendedQueue, nextVisited, [...pages, scannedPage]);
  };

  try {
    const pages = await processQueue(initialQueue, new Set(), []);
    const allImages = pages.flatMap((page) => page.images);
    const imagesWithIssues = allImages.filter((img) => img.audit.issues.length > 0).length;
    const issuesCount = allImages.reduce((sum, img) => sum + img.audit.issues.length, 0);

    return {
      options: {
        minViewport: pageConfig.minViewport,
        maxViewport: pageConfig.maxViewport,
        unit: pageConfig.unit,
        rootFontSize: pageConfig.rootFontSize,
        tolerance: pageConfig.tolerance,
        densities: pageConfig.densities,
      },
      pages,
      summary: {
        pagesScanned: pages.length,
        imagesScanned: allImages.length,
        issuesCount,
        imagesWithIssues,
      },
    };
  } finally {
    await browser.close();
  }
};
