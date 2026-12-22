import { describe, expect, it } from 'vitest';
import { parseCliArgs } from './cliArgs.js';

describe('parseCliArgs', () => {
  it('parses defaults for a single URL without a page limit', () => {
    const result = parseCliArgs(['http://localhost:4321']);
    expect(result).toEqual({
      kind: 'run',
      config: {
        urls: ['http://localhost:4321'],
        check: false,
        crawl: false,
        sitemap: undefined,
        maxPages: undefined,
        minViewport: 320,
        maxViewport: 1920,
        unit: 'px',
        rootFontSize: 16,
        tolerance: 1,
        densities: [1, 2],
        selector: 'img',
        requireAutoFallback: false,
        requireSrcset: false,
        pictureFormatOrder: undefined,
        json: false,
        quiet: false,
      },
    });
  });

  it('defaults maxPages to 20 only when --crawl is enabled', () => {
    const sitemapOnly = parseCliArgs(['--sitemap', 'https://example.com/sitemap.xml']);
    expect(sitemapOnly.kind).toBe('run');
    if (sitemapOnly.kind === 'run') {
      expect(sitemapOnly.config.maxPages).toBeUndefined();
    }

    const crawlDefault = parseCliArgs(['https://example.com', '--crawl']);
    expect(crawlDefault.kind).toBe('run');
    if (crawlDefault.kind === 'run') {
      expect(crawlDefault.config.maxPages).toBe(20);
    }

    const sitemapWithLimit = parseCliArgs([
      '--sitemap',
      'https://example.com/sitemap.xml',
      '--max-pages',
      '12',
    ]);
    expect(sitemapWithLimit.kind).toBe('run');
    if (sitemapWithLimit.kind === 'run') {
      expect(sitemapWithLimit.config.maxPages).toBe(12);
    }
  });

  it('parses check, crawl, rem unit, densities, and json options', () => {
    const result = parseCliArgs([
      'https://example.com',
      '--check',
      '--crawl',
      '--max-pages',
      '10',
      '--unit',
      'rem',
      '--tolerance',
      '2',
      '--densities',
      '1, 2, 3',
      '--json',
    ]);
    expect(result.kind).toBe('run');
    if (result.kind === 'run') {
      expect(result.config.check).toBe(true);
      expect(result.config.crawl).toBe(true);
      expect(result.config.maxPages).toBe(10);
      expect(result.config.unit).toBe('rem');
      expect(result.config.tolerance).toBe(2);
      expect(result.config.densities).toEqual([1, 2, 3]);
      expect(result.config.json).toBe(true);
    }
  });

  it('handles --help, --version, and invalid flags', () => {
    expect(parseCliArgs(['--help'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['-v'])).toEqual({ kind: 'version' });
    expect(() => parseCliArgs([])).toThrow(/Provide at least one URL/);
    expect(() => parseCliArgs(['https://example.com', '--unit', 'em'])).toThrow(/--unit/);
    expect(() =>
      parseCliArgs(['https://example.com', '--min-viewport', '1200', '--max-viewport', '800']),
    ).toThrow(/--min-viewport/);
    expect(() => parseCliArgs(['https://example.com', '--max-pages', '0'])).toThrow(/--max-pages/);
    expect(() => parseCliArgs(['https://example.com', '--max-pages', '1.5'])).toThrow(
      /--max-pages/,
    );
    expect(() => parseCliArgs(['https://example.com', '--densities', '1,foo'])).toThrow(
      /--densities/,
    );
    expect(() => parseCliArgs(['https://example.com', '--densities', '1,0'])).toThrow(
      /--densities/,
    );
    expect(() => parseCliArgs(['https://example.com', '--densities', '1,'])).toThrow(
      /--densities/,
    );
  });

  it('accepts a custom or disabled picture format order', () => {
    const custom = parseCliArgs(['https://example.com', '--picture-format-order', 'image/avif,image/webp']);
    expect(custom.kind === 'run' && custom.config.pictureFormatOrder).toEqual(['image/avif', 'image/webp']);
    const disabled = parseCliArgs(['https://example.com', '--no-picture-format-order']);
    expect(disabled.kind === 'run' && disabled.config.pictureFormatOrder).toBe(false);
    expect(() => parseCliArgs(['https://example.com', '--picture-format-order', 'image/webp', '--no-picture-format-order'])).toThrow(/either/);
  });
});
