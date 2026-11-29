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

export type PlaywrightPage = Pick<Page, 'url' | 'viewportSize' | 'setViewportSize' | 'evaluate'>;

export interface ScanPageOptions {
  readonly minViewport?: number;
  readonly maxViewport?: number;
  readonly unit?: SizeUnit;
  readonly rootFontSize?: number;
  readonly tolerance?: number;
  readonly densities?: readonly number[];
  readonly selector?: string;
  readonly includeLazyAuto?: boolean;
  readonly extraViewports?: readonly number[];
}

export interface ScanOptions extends ScanPageOptions {
  readonly urls: readonly string[];
  readonly crawl?: boolean;
  readonly sitemap?: string | undefined;
  readonly maxPages?: number;
}

export type ImageAuditStatus =
  | 'ok'
  | 'drift'
  | 'unreachable'
  | 'invalid'
  | 'missing'
  | 'auto'
  | 'no-sizes';

export interface DriftSample {
  readonly viewport: number;
  readonly renderedWidth: number;
  readonly predictedWidth: number;
  readonly diff: number;
}

export interface ImageAuditResult {
  readonly status: ImageAuditStatus;
  readonly issues: readonly string[];
  readonly maxDrift: number | undefined;
  readonly worstDrift: DriftSample | undefined;
  readonly unreachableEntries: readonly string[];
}

export interface ScannedImage {
  readonly selector: string;
  readonly src: string;
  readonly alt: string;
  readonly loading: string | null;
  readonly hasSrcset: boolean;
  readonly currentSizes: string | null;
  readonly suggestedSizes: string;
  readonly suggestedMaxWidth: number;
  readonly suggestedWidths: readonly number[];
  readonly fitMaxError: number;
  readonly segments: readonly FittedSegment[];
  readonly audit: ImageAuditResult;
}

export interface ScannedPage {
  readonly url: string;
  readonly measuredViewports: readonly number[];
  readonly images: readonly ScannedImage[];
}

export interface ScanSummary {
  readonly pagesScanned: number;
  readonly imagesScanned: number;
  readonly issuesCount: number;
  readonly imagesWithIssues: number;
}

export interface ScanReport {
  readonly options: {
    readonly minViewport: number;
    readonly maxViewport: number;
    readonly unit: SizeUnit;
    readonly rootFontSize: number;
    readonly tolerance: number;
    readonly densities: readonly number[];
  };
  readonly pages: readonly ScannedPage[];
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

const STANDARD_BREAKPOINTS = [375, 480, 640, 768, 1024, 1280, 1440, 1536] as const;
const COARSE_STEP_PX = 64;
const MAX_REFINEMENT_ROUNDS = 8;
const DEFAULT_VIEWPORT_HEIGHT = 900;

export const buildInitialViewports = (
  minViewport: number,
  maxViewport: number,
  extraBoundaries: readonly number[] = [],
): readonly number[] => {
  const stepCount = Math.floor((maxViewport - minViewport) / COARSE_STEP_PX);
  const gridPoints = Array.from({ length: stepCount + 1 }, (_, i) => minViewport + i * COARSE_STEP_PX);
  const standardPoints = STANDARD_BREAKPOINTS.filter(
    (bp) => bp >= minViewport && bp <= maxViewport,
  );
  const clampedExtra = extraBoundaries.filter((bp) => bp >= minViewport && bp <= maxViewport);
  return [
    ...new Set([minViewport, maxViewport, ...gridPoints, ...standardPoints, ...clampedExtra]),
  ].toSorted((a, b) => a - b);
};

const resolvePageConfig = (options: ScanPageOptions = {}): ResolvedPageConfig => ({
  minViewport: options.minViewport ?? 320,
  maxViewport: options.maxViewport ?? 1920,
  unit: options.unit ?? 'px',
  rootFontSize: options.rootFontSize ?? 16,
  tolerance: options.tolerance ?? 2,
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
