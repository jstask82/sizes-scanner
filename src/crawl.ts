const NON_HTML_EXTENSIONS = new Set([
  '.avif',
  '.bmp',
  '.css',
  '.eot',
  '.gif',
  '.ico',
  '.ics',
  '.jpeg',
  '.jpg',
  '.js',
  '.json',
  '.map',
  '.mjs',
  '.mp3',
  '.mp4',
  '.otf',
  '.pdf',
  '.png',
  '.rss',
  '.svg',
  '.ttf',
  '.txt',
  '.webm',
  '.webmanifest',
  '.webp',
  '.woff',
  '.woff2',
  '.xml',
  '.zip',
]);

/** Parsed XML sitemap payload (`<urlset>` or `<sitemapindex>`). */
export interface ParsedSitemap {
  /** Whether the XML represents a direct URL list (`'urlset'`) or nested sitemap index (`'sitemapindex'`). */
  readonly kind: 'urlset' | 'sitemapindex';
  /** Decoded `<loc>` URL entries found in the XML. */
  readonly locs: readonly string[];
}

const decodeXmlEntities = (value: string): string =>
  value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'");

/**
 * Resolves and normalizes an HTTP(S) HTML page URL (strips hash fragments, trims trailing slashes,
 * and rejects non-HTML asset extensions such as images, fonts, feeds, or scripts).
 */
export const normalizePageUrl = (rawUrl: string, baseUrl?: string): string | undefined => {
  try {
    const parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    parsed.hash = '';

    const lastSegment = parsed.pathname.split('/').at(-1) ?? '';
    const dotIndex = lastSegment.lastIndexOf('.');
    if (dotIndex > 0) {
      const ext = lastSegment.slice(dotIndex).toLowerCase();
      if (NON_HTML_EXTENSIONS.has(ext)) return undefined;
    }

    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1);
    }
    return parsed.href;
  } catch {
    return undefined;
  }
};

/** Resolves relative hrefs against `pageUrl` and keeps only unique HTML links matching `allowedOrigins` (or `pageUrl`'s origin). */
export const filterSameOriginLinks = (
  hrefs: readonly string[],
  pageUrl: string,
  allowedOrigins?: ReadonlySet<string>,
): readonly string[] => {
  const defaultOrigin = new URL(pageUrl).origin;
  return [
    ...new Set(
      hrefs
        .map((href) => normalizePageUrl(href, pageUrl))
        .filter((url): url is string => {
          if (url === undefined) return false;
          const linkOrigin = new URL(url).origin;
          return allowedOrigins ? allowedOrigins.has(linkOrigin) : linkOrigin === defaultOrigin;
        }),
    ),
  ];
};

/** Parses a `sitemap.xml` string into a {@link ParsedSitemap}. */
export const parseSitemapXml = (xml: string): ParsedSitemap => {
  const isIndex = /<sitemapindex\b/i.test(xml);
  const locs = [...xml.matchAll(/<loc\s*>([^<]+)<\/loc>/gi)]
    .map((match) => decodeXmlEntities((match[1] ?? '').trim()))
    .filter(Boolean);
  return { kind: isIndex ? 'sitemapindex' : 'urlset', locs };
};

/** Default maximum number of pages to scan when link crawling (`--crawl`) is enabled. */
export const DEFAULT_CRAWL_MAX_PAGES = 20;

const collectSitemapUrls = async (
  sitemapUrl: string,
  maxPages: number,
  fetchFn: typeof fetch,
  visitedSitemaps: Set<string>,
  collected: Set<string>,
): Promise<void> => {
  if (collected.size >= maxPages || visitedSitemaps.has(sitemapUrl)) return;
  visitedSitemaps.add(sitemapUrl);

  const response = await fetchFn(sitemapUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch sitemap "${sitemapUrl}" (HTTP ${response.status})`);
  }
  const parsed = parseSitemapXml(await response.text());

  if (parsed.kind === 'urlset') {
    for (const loc of parsed.locs) {
      if (collected.size >= maxPages) break;
      const normalized = normalizePageUrl(loc);
      if (normalized !== undefined) {
        collected.add(normalized);
      }
    }
    return;
  }

  for (const childSitemapUrl of parsed.locs) {
    if (collected.size >= maxPages) break;
    await collectSitemapUrls(childSitemapUrl, maxPages, fetchFn, visitedSitemaps, collected);
  }
};

/**
 * Fetches a `sitemap.xml` (recursively resolving `<sitemapindex>` entries) and returns up to
 * `maxPages` normalized page URLs (all entries by default).
 */
export const fetchSitemapUrls = async (
  sitemapUrl: string,
  maxPages = Number.POSITIVE_INFINITY,
  fetchFn: typeof fetch = fetch,
  visitedSitemaps: ReadonlySet<string> = new Set(),
): Promise<readonly string[]> => {
  if (maxPages <= 0 || visitedSitemaps.has(sitemapUrl)) return [];
  const collected = new Set<string>();
  await collectSitemapUrls(sitemapUrl, maxPages, fetchFn, new Set(visitedSitemaps), collected);
  return [...collected];
};
