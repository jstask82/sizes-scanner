import { parseArgs } from 'node:util';
import { DEFAULT_CRAWL_MAX_PAGES } from './crawl.js';
import type { SizeUnit } from './sizes.js';

export interface CliConfig {
  readonly urls: readonly string[];
  readonly check: boolean;
  readonly crawl: boolean;
  readonly sitemap: string | undefined;
  readonly maxPages: number | undefined;
  readonly minViewport: number;
  readonly maxViewport: number;
  readonly unit: SizeUnit;
  readonly rootFontSize: number;
  readonly tolerance: number;
  readonly densities: readonly number[];
  readonly selector: string;
  readonly requireAutoFallback: boolean;
  readonly requireSrcset: boolean;
  readonly pictureFormatOrder: readonly string[] | false | undefined;
  readonly json: boolean;
  readonly quiet: boolean;
}

export type ParsedCliAction =
  | { readonly kind: 'help' }
  | { readonly kind: 'version' }
  | { readonly kind: 'run'; readonly config: CliConfig };

export const HELP_TEXT = `sizes-scanner — Scan web pages with Playwright to suggest and audit HTML sizes & srcset widths

Usage:
  sizes-scanner <url...> [options]
  sizes-scanner --sitemap <sitemap-url> [options]

Modes:
  (default)               Report sizes, srcset widths, and audit findings for every visible image
  --check                 Exit with code 1 if the scan finds any audit issues

Discovery:
  --crawl                 Follow same-origin internal links starting from the given URL(s)
  --sitemap <url>         Load target URLs from a sitemap.xml (supports urlset & sitemapindex)
  --max-pages <n>         Maximum number of pages to scan (default: 20 with --crawl, unlimited otherwise)

Measurement & Formatting:
  --min-viewport <px>     Lowest viewport width to scan (default: 320)
  --max-viewport <px>     Highest viewport width to scan (default: 1920)
  --unit <px|rem>         Length unit in suggested sizes attributes (default: px)
  --root-font-size <px>   Initial font size for rem resolution (default: 16)
  --tolerance <px>        Max audit drift in px (default: 1). Suggestions use the smaller of this value and 1px
  --densities <list>      Comma-separated DPRs for derived widths (default: 1,2)
  --selector <css>        CSS selector for images to inspect (default: img)
  --require-auto-fallback Require a fallback for lazy sizes="auto" (default: false)
  --require-srcset        Treat missing img or picture source srcset as an issue (default: warning)
  --picture-format-order <list>  Preferred MIME types, comma-separated (default: image/heic,image/avif,image/webp)
  --no-picture-format-order      Disable picture format order warnings

Output:
  --json                  Print machine-readable JSON output
  --quiet                 Only print images with issues and the summary in terminal output
  -h, --help              Show this help message
  -v, --version           Show version
`;

const parsePositiveNumber = (raw: string | undefined, flag: string, fallback: number): number => {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--${flag} must be a positive number (received "${raw}")`);
  }
  return value;
};

const parsePositiveInteger = (raw: string, flag: string): number => {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--${flag} must be a positive integer (received "${raw}")`);
  }
  return value;
};

const parseUnit = (raw: string | undefined): SizeUnit => {
  if (raw === undefined || raw === 'px') return 'px';
  if (raw === 'rem') return 'rem';
  throw new Error(`--unit must be "px" or "rem" (received "${raw}")`);
};

const parseDensities = (raw: string | undefined): readonly number[] => {
  if (raw === undefined) return [1, 2];
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length === 0 || parts.some((part) => part.length === 0)) {
    throw new Error(`--densities must contain positive numbers (received "${raw}")`);
  }
  return parts.map((part) => {
    const value = Number(part);
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`--densities must contain positive numbers (received "${raw}")`);
    }
    return value;
  });
};

export const parseCliArgs = (argv: readonly string[]): ParsedCliAction => {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      check: { type: 'boolean', default: false },
      crawl: { type: 'boolean', default: false },
      sitemap: { type: 'string' },
      'max-pages': { type: 'string' },
      'min-viewport': { type: 'string' },
      'max-viewport': { type: 'string' },
      unit: { type: 'string' },
      'root-font-size': { type: 'string' },
      tolerance: { type: 'string' },
      densities: { type: 'string' },
      selector: { type: 'string' },
      'require-auto-fallback': { type: 'boolean', default: false },
      'require-srcset': { type: 'boolean', default: false },
      'picture-format-order': { type: 'string' },
      'no-picture-format-order': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  if (values.help) return { kind: 'help' };
  if (values.version) return { kind: 'version' };

  const minViewport = Math.round(parsePositiveNumber(values['min-viewport'], 'min-viewport', 320));
  const maxViewport = Math.round(parsePositiveNumber(values['max-viewport'], 'max-viewport', 1920));
  if (minViewport >= maxViewport) {
    throw new Error(
      `--min-viewport (${minViewport}) must be smaller than --max-viewport (${maxViewport})`,
    );
  }

  const urls = positionals.map((url) => url.trim()).filter(Boolean);
  if (urls.length === 0 && !values.sitemap) {
    throw new Error('Provide at least one URL or --sitemap <url>. Run with --help for usage.');
  }
  if (values['no-picture-format-order'] && values['picture-format-order'] !== undefined) {
    throw new Error('Use either --picture-format-order or --no-picture-format-order');
  }

  return {
    kind: 'run',
    config: {
      urls,
      check: values.check,
      crawl: values.crawl,
      sitemap: values.sitemap,
      maxPages:
        values['max-pages'] !== undefined
          ? parsePositiveInteger(values['max-pages'], 'max-pages')
          : values.crawl
            ? DEFAULT_CRAWL_MAX_PAGES
            : undefined,
      minViewport,
      maxViewport,
      unit: parseUnit(values.unit),
      rootFontSize: parsePositiveNumber(values['root-font-size'], 'root-font-size', 16),
      tolerance: parsePositiveNumber(values.tolerance, 'tolerance', 1),
      densities: parseDensities(values.densities),
      selector: values.selector ?? 'img',
      requireAutoFallback: values['require-auto-fallback'],
      requireSrcset: values['require-srcset'],
      pictureFormatOrder: values['no-picture-format-order']
        ? false
        : values['picture-format-order']?.split(',').map((type) => type.trim().toLowerCase()),
      json: values.json,
      quiet: values.quiet,
    },
  };
};
