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

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const decodeXmlEntities = (value: string): string =>
  value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return XML_ENTITIES[lower] ?? full;
  });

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
  const withoutComments = xml.replace(/<!--[\s\S]*?-->/g, '');
  const isIndex = /<sitemapindex\b/i.test(withoutComments);
  const locs = [
    ...withoutComments.matchAll(/<loc\s*>(?:\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*|([^<]*))<\/loc>/gi),
  ]
    .map((match) => {
      const cdata = match[1];
      const text = match[2];
      return cdata !== undefined ? cdata.trim() : decodeXmlEntities((text ?? '').trim());
    })
    .filter(Boolean);
  return { kind: isIndex ? 'sitemapindex' : 'urlset', locs };
};

/** Default maximum number of pages to scan when link crawling (`--crawl`) is enabled. */
export const DEFAULT_CRAWL_MAX_PAGES = 20;

const MAX_SITEMAP_FETCHES = 100;

const resolveHttpUrl = (rawUrl: string, baseUrl?: string): string | undefined => {
  try {
    const parsed = baseUrl ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
};

const collectSitemapUrls = async (
  sitemapUrl: string,
  maxPages: number,
  fetchFn: typeof fetch,
  visitedSitemaps: Set<string>,
  collected: Set<string>,
): Promise<void> => {
  const normalizedSitemapUrl = resolveHttpUrl(sitemapUrl);
  if (
    !normalizedSitemapUrl ||
    collected.size >= maxPages ||
    visitedSitemaps.has(normalizedSitemapUrl) ||
    visitedSitemaps.size >= MAX_SITEMAP_FETCHES
  ) {
    return;
  }
  visitedSitemaps.add(normalizedSitemapUrl);

  const response = await fetchFn(normalizedSitemapUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch sitemap "${normalizedSitemapUrl}" (HTTP ${response.status})`);
  }
  const parsed = parseSitemapXml(await response.text());

  if (parsed.kind === 'urlset') {
    for (const loc of parsed.locs) {
      if (collected.size >= maxPages) break;
      const normalized = normalizePageUrl(loc, normalizedSitemapUrl);
      if (normalized !== undefined) {
        collected.add(normalized);
      }
    }
    return;
  }

  for (const childSitemapLoc of parsed.locs) {
    if (collected.size >= maxPages || visitedSitemaps.size >= MAX_SITEMAP_FETCHES) break;
    const childUrl = resolveHttpUrl(childSitemapLoc, normalizedSitemapUrl);
    if (childUrl) {
      await collectSitemapUrls(childUrl, maxPages, fetchFn, visitedSitemaps, collected);
    }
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
