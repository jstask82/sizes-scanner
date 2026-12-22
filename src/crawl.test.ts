import { describe, expect, it } from 'vitest';
import {
  fetchSitemapUrls,
  filterSameOriginLinks,
  normalizePageUrl,
  parseSitemapXml,
} from './crawl.js';

describe('normalizePageUrl & filterSameOriginLinks', () => {
  it('preserves trailing slashes, removes hashes, and rejects non-HTML asset URLs', () => {
    expect(normalizePageUrl('https://example.com/djs/#top')).toBe('https://example.com/djs/');
    expect(normalizePageUrl('https://example.com/')).toBe('https://example.com/');
    expect(normalizePageUrl('https://example.com/photo.avif')).toBeUndefined();
    expect(normalizePageUrl('mailto:test@example.com')).toBeUndefined();
  });

  it('keeps only unique same-origin HTML links and enforces explicit allowedOrigins across redirects', () => {
    const links = filterSameOriginLinks(
      ['/djs/', '/djs#team', '/logo.svg', 'https://other.org/page', '/links'],
      'https://example.com/',
    );
    expect(links).toEqual(['https://example.com/djs/', 'https://example.com/djs', 'https://example.com/links']);

    const afterExternalRedirect = filterSameOriginLinks(
      ['/repo', 'https://example.com/about'],
      'https://other.org/landing',
      new Set(['https://example.com']),
    );
    expect(afterExternalRedirect).toEqual(['https://example.com/about']);
  });
});

describe('parseSitemapXml & fetchSitemapUrls', () => {
  it('parses urlset XML, supports CDATA, strips comments, and decodes entities in a single pass', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <!-- <url><loc>https://example.com/commented-out</loc></url> -->
        <url><loc>https://example.com/</loc></url>
        <url><loc>https://example.com/events?a=1&amp;b=2</loc></url>
        <url><loc>https://example.com/literal?x=&amp;lt;1</loc></url>
        <url><loc><![CDATA[https://example.com/cdata?x=1&y=2]]></loc></url>
      </urlset>`;
    expect(parseSitemapXml(xml)).toEqual({
      kind: 'urlset',
      locs: [
        'https://example.com/',
        'https://example.com/events?a=1&b=2',
        'https://example.com/literal?x=&lt;1',
        'https://example.com/cdata?x=1&y=2',
      ],
    });
  });

  it('recursively resolves sitemapindex up to maxPages', async () => {
    const responses = new Map<string, string>([
      [
        'https://example.com/sitemap-index.xml',
        '<sitemapindex><sitemap><loc>https://example.com/sitemap-0.xml</loc></sitemap></sitemapindex>',
      ],
      [
        'https://example.com/sitemap-0.xml',
        '<urlset><url><loc>https://example.com/</loc></url><url><loc>https://example.com/djs</loc></url><url><loc>https://example.com/links</loc></url></urlset>',
      ],
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const body = responses.get(String(input));
      return new Response(body ?? '', { status: body ? 200 : 404 });
    };

    const urls = await fetchSitemapUrls('https://example.com/sitemap-index.xml', 2, mockFetch);
    expect(urls).toEqual(['https://example.com/', 'https://example.com/djs']);

    const allUrls = await fetchSitemapUrls('https://example.com/sitemap-index.xml', undefined, mockFetch);
    expect(allUrls).toEqual([
      'https://example.com/',
      'https://example.com/djs',
      'https://example.com/links',
    ]);
  });

  it('deduplicates overlapping child sitemaps without under-filling maxPages', async () => {
    const responses = new Map<string, string>([
      [
        'https://example.com/sitemap-index.xml',
        '<sitemapindex><sitemap><loc>https://example.com/s1.xml</loc></sitemap><sitemap><loc>https://example.com/s2.xml</loc></sitemap></sitemapindex>',
      ],
      [
        'https://example.com/s1.xml',
        '<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b</loc></url></urlset>',
      ],
      [
        'https://example.com/s2.xml',
        '<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/c</loc></url></urlset>',
      ],
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const body = responses.get(String(input));
      return new Response(body ?? '', { status: body ? 200 : 404 });
    };

    const urls = await fetchSitemapUrls('https://example.com/sitemap-index.xml', 3, mockFetch);
    expect(urls).toEqual([
      'https://example.com/a',
      'https://example.com/b',
      'https://example.com/c',
    ]);
  });
});
