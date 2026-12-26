import {
  DEFAULT_CRAWL_MAX_PAGES,
  fetchSitemapUrls,
  filterSameOriginLinks,
  normalizePageUrl,
} from './crawl.js';
import {
  hasWidthDescriptorInSrcset,
  resolveLayoutConfig,
  scanImageLayout,
  type LayoutImage,
  type LayoutScanOptions,
  type ScannedImage,
} from './layout.js';
import type { SizeUnit } from './sizes.js';

export {
  buildInitialViewports,
  type DriftSample,
  type ImageAuditResult,
  type ImageAuditStatus,
  type ScannedImage,
} from './layout.js';

/** Minimal Playwright `Page` surface required by {@link scanPage}. */
export interface PlaywrightPage {
  url(): string;
  viewportSize(): { width: number; height: number } | null;
  setViewportSize(viewportSize: { width: number; height: number }): Promise<void>;
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
  evaluate<R>(pageFunction: () => R | Promise<R>): Promise<R>;
}

interface PlaywrightResponse {
  ok(): boolean;
  status(): number;
}

interface PlaywrightBrowserPage extends PlaywrightPage {
  goto(url: string, options?: { waitUntil?: 'load' }): Promise<PlaywrightResponse | null>;
  waitForLoadState(state?: 'networkidle', options?: { timeout?: number }): Promise<void>;
}

interface PlaywrightBrowserContext {
  newPage(): Promise<PlaywrightBrowserPage>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  newContext(options?: {
    viewport?: { width: number; height: number };
  }): Promise<PlaywrightBrowserContext>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  readonly chromium: {
    launch(options?: { headless?: boolean }): Promise<PlaywrightBrowser>;
  };
}

const PLAYWRIGHT_SPECIFIER = 'playwright';

const isMissingPlaywrightError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false;
  return (
    error.message.includes(`'${PLAYWRIGHT_SPECIFIER}'`) ||
    error.message.includes(`"${PLAYWRIGHT_SPECIFIER}"`)
  );
};

const loadPlaywright = async (): Promise<PlaywrightModule> => {
  try {
    return (await import(/* @vite-ignore */ PLAYWRIGHT_SPECIFIER)) as PlaywrightModule;
  } catch (error: unknown) {
    if (isMissingPlaywrightError(error)) {
      throw new Error(
        'Playwright is required for scanSite() and the sizes-scanner CLI. Install it with: npm install --save-dev playwright && npx playwright install chromium',
        { cause: error },
      );
    }
    throw error;
  }
};

/** Configuration for scanning a Playwright page via {@link scanPage}. */
export interface ScanPageOptions extends LayoutScanOptions {
  /** CSS selector specifying which image elements to measure on the page. Defaults to `'img'`. */
  readonly selector?: string;
}

/** Configuration options for multi-page site scans via {@link scanSite}. */
export interface ScanOptions extends ScanPageOptions {
  /** One or more starting HTTP(S) URLs to scan. */
  readonly urls: readonly string[];
  /** Follow same-origin internal `<a href>` links discovered on scanned pages. Defaults to `false`. */
  readonly crawl?: boolean;
  /** Optional `sitemap.xml` (or `<sitemapindex>`) URL to load additional routes from. */
  readonly sitemap?: string | undefined;
  /** Maximum total number of pages to scan across explicit URLs, crawled links, and sitemaps. Defaults to `20` when `crawl` is `true`, and unlimited otherwise. */
  readonly maxPages?: number | undefined;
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
  /** Whether additional discovered pages were skipped because `maxPages` was reached. */
  readonly pageLimitReached: boolean;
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
    readonly maxPages?: number;
  };
  /** Per-page scan results in crawl order. */
  readonly pages: readonly ScannedPage[];
  /** Aggregate scan summary. */
  readonly summary: ScanSummary;
}

const HIDE_SCROLLBARS_CSS = `
  html {
    scrollbar-gutter: auto !important;
    scrollbar-width: none !important;
  }
  html::-webkit-scrollbar {
    display: none !important;
  }
`;

const DEFAULT_VIEWPORT_HEIGHT = 900;
const NETWORK_IDLE_SETTLE_MS = 3_000;

type ResolvedPageConfig = Required<ScanPageOptions>;

type RawDomImage = {
  readonly selector: string;
  readonly src: string;
  readonly alt: string;
  readonly loading: string | null;
  readonly imgSrcset: string;
  readonly pictureSources: readonly {
    readonly srcset: string;
    readonly sizes: string | null;
    readonly media: string | null;
    readonly type: string | null;
    readonly typeSupported?: boolean;
  }[];
  readonly currentSizes: string | null;
};

const toLayoutImage = ({ imgSrcset, pictureSources, ...rest }: RawDomImage): LayoutImage => ({
  id: rest.selector,
  ...rest,
  hasSrcset: Boolean(imgSrcset) || pictureSources.length > 0,
  hasWidthSrcset: hasWidthDescriptorInSrcset(imgSrcset),
  pictureSources,
});

const resolveSourceTypes = async (
  page: PlaywrightPage,
  images: readonly RawDomImage[],
  cache: Map<string, boolean>,
): Promise<readonly LayoutImage[]> => {
  const types = [...new Set(images.flatMap((image) => image.pictureSources
    .map((source) => source.type?.trim().toLowerCase())
    .filter((type): type is string => Boolean(type) && !cache.has(type!))))];
  if (types.length) {
    const support = await page.evaluate(async (mimeTypes: string[]) => {
      const probes = mimeTypes.map((type) => {
        const picture = document.createElement('picture');
        const source = document.createElement('source');
        source.type = type;
        source.srcset = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==#source';
        const image = document.createElement('img');
        image.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==#fallback';
        picture.append(source, image);
        return image;
      });
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
        setTimeout(resolve, 32);
      });
      return probes.map((image) => image.currentSrc.endsWith('#source'));
    }, types);
    types.forEach((type, index) => cache.set(type, support[index] ?? false));
  }
  return images.map((image) => toLayoutImage({
    ...image,
    pictureSources: image.pictureSources.map((source) => {
      const type = source.type?.trim().toLowerCase();
      return type ? { ...source, typeSupported: cache.get(type) ?? false } : source;
    }),
  }));
};

const resolvePageConfig = (options: ScanPageOptions): ResolvedPageConfig => ({
  ...resolveLayoutConfig(options),
  selector: options.selector ?? 'img',
});

const injectScrollbarStyle = async (page: PlaywrightPage): Promise<void> => {
  await page.evaluate((css: string) => {
    const win = window as Window & { __sizesScannerSheet?: CSSStyleSheet };
    if (win.__sizesScannerSheet) return;
    if (typeof CSSStyleSheet !== 'undefined' && Array.isArray(document.adoptedStyleSheets)) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      win.__sizesScannerSheet = sheet;
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      return;
    }
    if (document.querySelector('style[data-sizes-scanner-style]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-sizes-scanner-style', '');
    style.textContent = css;
    (document.head ?? document.documentElement).appendChild(style);
  }, HIDE_SCROLLBARS_CSS);
};

const cleanupDomArtifacts = async (page: PlaywrightPage): Promise<void> => {
  await page.evaluate(() => {
    const win = window as Window & { __sizesScannerSheet?: CSSStyleSheet };
    if (win.__sizesScannerSheet && Array.isArray(document.adoptedStyleSheets)) {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (sheet) => sheet !== win.__sizesScannerSheet,
      );
      delete win.__sizesScannerSheet;
    }
    document.querySelector('style[data-sizes-scanner-style]')?.remove();
  });
};

const inspectPageDom = async (
  page: PlaywrightPage,
  selector: string,
  typeSupport: Map<string, boolean>,
): Promise<{ readonly images: readonly LayoutImage[]; readonly links: readonly string[] }> => {
  const { rawImages, links } = await page.evaluate((imgSelector: string) => {
    const buildCssPath = (el: Element): string => {
      const id = el.getAttribute('id');
      if (id) {
        const escaped = `#${CSS.escape(id)}`;
        if (document.querySelectorAll(escaped).length === 1) return escaped;
      }
      const tag = el.tagName.toLowerCase();
      const parent = el.parentElement;
      if (!parent || tag === 'body' || tag === 'html') return tag;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === el.tagName);
      const index = siblings.indexOf(el) + 1;
      const part = siblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag;
      return `${buildCssPath(parent)} > ${part}`;
    };

    const rawImages = Array.from(document.querySelectorAll(imgSelector)).map((node) => {
      const picture = node.parentElement?.tagName === 'PICTURE' ? node.parentElement : null;
      const pictureChildren = picture ? Array.from(picture.children) : [];
      const nodeIndex = picture ? pictureChildren.indexOf(node) : -1;
      const pictureSources = picture
        ? pictureChildren
            .slice(0, nodeIndex)
            .filter((s) => s.tagName === 'SOURCE' && Boolean(s.getAttribute('srcset')?.trim()))
            .map((s) => ({
              srcset: s.getAttribute('srcset')?.trim() ?? '',
              sizes: s.getAttribute('sizes'),
              media: s.getAttribute('media')?.trim() || null,
              type: s.getAttribute('type')?.trim() || null,
            }))
        : [];
      return {
        selector: buildCssPath(node),
        src: node.getAttribute('src') ?? '',
        alt: node.getAttribute('alt') ?? '',
        loading: node.getAttribute('loading'),
        imgSrcset: node.getAttribute('srcset')?.trim() ?? '',
        pictureSources,
        currentSizes: node.getAttribute('sizes'),
      };
    });

    const links = Array.from(document.querySelectorAll('a[href]'))
      .map((a) => {
        const href = a.getAttribute('href');
        if (!href) return '';
        try {
          return new URL(href, document.baseURI).href;
        } catch {
          return '';
        }
      })
      .filter(Boolean);

    return { rawImages, links };
  }, selector);

  return { images: await resolveSourceTypes(page, rawImages, typeSupport), links };
};

const measureWidthsAtViewport = async (
  page: PlaywrightPage,
  imgSelector: string,
  knownSelectors: Set<string>,
  viewport: number,
  viewportHeight: number,
  queries: readonly string[],
  typeSupport: Map<string, boolean>,
) => {
  await page.setViewportSize({ width: viewport, height: viewportHeight });
  const { entries, discoveredRaw, matches } = await page.evaluate(
    async ({ selector, known, mediaQueries }) => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
        setTimeout(resolve, 32);
      });

      const knownSet = new Set(known);
      const buildCssPath = (el: Element): string => {
        const id = el.getAttribute('id');
        if (id) {
          const escaped = `#${CSS.escape(id)}`;
          if (document.querySelectorAll(escaped).length === 1) return escaped;
        }
        const tag = el.tagName.toLowerCase();
        const parent = el.parentElement;
        if (!parent || tag === 'body' || tag === 'html') return tag;
        const siblings = Array.from(parent.children).filter((child) => child.tagName === el.tagName);
        const index = siblings.indexOf(el) + 1;
        const part = siblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag;
        return `${buildCssPath(parent)} > ${part}`;
      };

      const discovered: RawDomImage[] = [];
      const entries = Array.from(document.querySelectorAll(selector)).map((node) => {
        const path = buildCssPath(node);
        if (!knownSet.has(path)) {
          knownSet.add(path);
          const picture = node.parentElement?.tagName === 'PICTURE' ? node.parentElement : null;
          const pictureChildren = picture ? Array.from(picture.children) : [];
          const nodeIndex = picture ? pictureChildren.indexOf(node) : -1;
          const pictureSources = picture
            ? pictureChildren
                .slice(0, nodeIndex)
                .filter((s) => s.tagName === 'SOURCE' && Boolean(s.getAttribute('srcset')?.trim()))
                .map((s) => ({
                  srcset: s.getAttribute('srcset')?.trim() ?? '',
                  sizes: s.getAttribute('sizes'),
                  media: s.getAttribute('media')?.trim() || null,
                  type: s.getAttribute('type')?.trim() || null,
                }))
            : [];
          discovered.push({
            selector: path,
            src: node.getAttribute('src') ?? '',
            alt: node.getAttribute('alt') ?? '',
            loading: node.getAttribute('loading'),
            imgSrcset: node.getAttribute('srcset')?.trim() ?? '',
            pictureSources,
            currentSizes: node.getAttribute('sizes'),
          });
        }
        const bounds = node.getBoundingClientRect();
        if (bounds.width === 0) return [path, 0] as const;
        const style = window.getComputedStyle(node);
        const width = Number.parseFloat(style.width);
        if (!Number.isFinite(width)) return [path, bounds.width] as const;
        const edges = style.boxSizing === 'border-box'
          ? Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight) +
            Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.borderRightWidth)
          : 0;
        return [path, Math.max(0, width - edges)] as const;
      });

      return {
        entries,
        discoveredRaw: discovered,
        matches: mediaQueries.filter((query) => window.matchMedia(query).matches),
      };
    },
    { selector: imgSelector, known: [...knownSelectors], mediaQueries: queries },
  );

  const discoveredImages = await resolveSourceTypes(page, discoveredRaw, typeSupport);
  for (const img of discoveredImages) {
    knownSelectors.add(img.id);
  }
  return {
    widths: new Map(entries),
    matchingQueries: new Set(matches),
    discoveredImages,
  };
};

const scanLoadedPage = async (
  page: PlaywrightPage,
  config: ResolvedPageConfig,
  allowedOrigins?: ReadonlySet<string>,
): Promise<{ readonly scannedPage: ScannedPage; readonly discoveredLinks: readonly string[] }> => {
  const originalViewport = page.viewportSize();
  const viewportHeight = originalViewport?.height ?? DEFAULT_VIEWPORT_HEIGHT;

  await injectScrollbarStyle(page);
  try {
    const typeSupport = new Map<string, boolean>();
    const { images: rawImages, links } = await inspectPageDom(page, config.selector, typeSupport);
    const knownSelectors = new Set(rawImages.map((img) => img.id));
    const layout = await scanImageLayout(
      rawImages,
      (viewport, queries) =>
        measureWidthsAtViewport(page, config.selector, knownSelectors, viewport, viewportHeight, queries, typeSupport),
      config,
    );
    const pageUrl = page.url();
    return {
      scannedPage: { url: pageUrl, ...layout },
      discoveredLinks: pageUrl.startsWith('http')
        ? filterSameOriginLinks(links, pageUrl, allowedOrigins)
        : [],
    };
  } finally {
    await cleanupDomArtifacts(page);
    if (originalViewport) {
      await page.setViewportSize(originalViewport);
    }
  }
};

/**
 * Resizes the supplied Playwright page to measure its images at different viewport widths. Returns suggested
 * `sizes` and `srcset` widths and reports problems with the existing image attributes.
 */
export const scanPage = async (
  page: PlaywrightPage,
  options: ScanPageOptions = {},
): Promise<ScannedPage> => {
  const { scannedPage } = await scanLoadedPage(page, resolvePageConfig(options));
  return scannedPage;
};

const scanUrlInBrowser = async (
  browser: PlaywrightBrowser,
  url: string,
  config: ResolvedPageConfig,
  {
    visited,
    allowedOrigins,
    enforceOrigin,
  }: {
    readonly visited: Set<string>;
    readonly allowedOrigins: Set<string>;
    readonly enforceOrigin: boolean;
  },
): Promise<
  | { readonly scannedPage: ScannedPage; readonly discoveredLinks: readonly string[] }
  | undefined
> => {
  const context = await browser.newContext({
    viewport: { width: config.maxViewport, height: DEFAULT_VIEWPORT_HEIGHT },
  });
  try {
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'load' });
    const finalUrl = page.url();
    const finalOrigin = new URL(finalUrl).origin;
    if (enforceOrigin && !allowedOrigins.has(finalOrigin)) {
      return undefined;
    }
    if (response && !response.ok()) {
      throw new Error(`Failed to load page "${finalUrl}" (HTTP ${response.status()})`);
    }
    await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_SETTLE_MS }).catch(() => {});
    const finalNormalized = normalizePageUrl(finalUrl);
    if (finalNormalized && finalNormalized !== url && visited.has(finalNormalized)) {
      return undefined;
    }
    if (!enforceOrigin) {
      allowedOrigins.add(finalOrigin);
    }
    if (finalNormalized) {
      visited.add(finalNormalized);
    }
    return await scanLoadedPage(page, config, allowedOrigins);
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
  const crawl = options.crawl ?? false;
  const maxPages = options.maxPages ?? (crawl ? DEFAULT_CRAWL_MAX_PAGES : undefined);
  if (maxPages !== undefined && (Number.isNaN(maxPages) || maxPages < 1)) {
    throw new Error(`maxPages must be at least 1 (received ${maxPages})`);
  }
  const hasPageLimit = maxPages !== undefined && Number.isFinite(maxPages);
  const resolvedMaxPages = hasPageLimit ? Math.floor(maxPages) : Number.POSITIVE_INFINITY;
  const pageConfig = resolvePageConfig(options);

  const sitemapLimit = hasPageLimit ? resolvedMaxPages + 1 : Number.POSITIVE_INFINITY;
  const sitemapUrls = options.sitemap ? await fetchSitemapUrls(options.sitemap, sitemapLimit) : [];
  const uniqueInitial = [
    ...new Set(
      [...options.urls, ...sitemapUrls]
        .map((url) => normalizePageUrl(url))
        .filter((url): url is string => url !== undefined),
    ),
  ];
  const initialQueue = hasPageLimit ? uniqueInitial.slice(0, resolvedMaxPages) : uniqueInitial;
  let pageLimitReached = hasPageLimit && uniqueInitial.length > resolvedMaxPages;

  if (initialQueue.length === 0) {
    throw new Error('No valid HTTP(S) URLs to scan');
  }

  const { chromium } = await loadPlaywright();
  const browser = await chromium.launch({ headless: true });

  try {
    const queue = [...initialQueue];
    const initialSet = new Set(initialQueue);
    const allowedOrigins = new Set(initialQueue.map((url) => new URL(url).origin));
    const queued = new Set(initialQueue);
    const visited = new Set<string>();
    const pages: ScannedPage[] = [];

    for (let index = 0; index < queue.length; index++) {
      const nextUrl = queue[index];
      if (!nextUrl || visited.has(nextUrl)) continue;
      if (pages.length >= resolvedMaxPages) {
        pageLimitReached = true;
        break;
      }

      visited.add(nextUrl);
      const scanned = await scanUrlInBrowser(browser, nextUrl, pageConfig, {
        visited,
        allowedOrigins,
        enforceOrigin: !initialSet.has(nextUrl),
      });
      if (!scanned) continue;
      const { scannedPage, discoveredLinks } = scanned;
      pages.push(scannedPage);

      if (crawl) {
        for (const link of discoveredLinks) {
          if (!visited.has(link) && !queued.has(link)) {
            queued.add(link);
            queue.push(link);
          }
        }
      }
    }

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
        ...(hasPageLimit ? { maxPages: resolvedMaxPages } : {}),
      },
      pages,
      summary: {
        pagesScanned: pages.length,
        imagesScanned: allImages.length,
        issuesCount,
        imagesWithIssues,
        pageLimitReached,
      },
    };
  } finally {
    await browser.close();
  }
};
