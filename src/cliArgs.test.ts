import { describe, expect, it } from 'vitest';
import { parseCliArgs } from './cliArgs.js';

describe('parseCliArgs', () => {
  it('parses defaults for a single URL', () => {
    const result = parseCliArgs(['http://localhost:4321']);
    expect(result).toEqual({
      kind: 'run',
      config: {
        urls: ['http://localhost:4321'],
        check: false,
        crawl: false,
        sitemap: undefined,
        maxPages: 20,
        minViewport: 320,
        maxViewport: 1920,
        unit: 'px',
        rootFontSize: 16,
        tolerance: 1,
        densities: [1, 2],
        selector: 'img',
        requireAutoFallback: false,
        requireSrcset: false,
        json: false,
        quiet: false,
      },
    });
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
  });
});
