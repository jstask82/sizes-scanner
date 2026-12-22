#!/usr/bin/env node
import { createRequire } from 'node:module';
import { HELP_TEXT, parseCliArgs } from './cliArgs.js';
import { formatJsonReport, formatTerminalReport } from './report.js';
import { scanSite } from './scanner.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { readonly version: string };

const run = async (argv: readonly string[]): Promise<number> => {
  const action = parseCliArgs(argv);

  if (action.kind === 'help') {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (action.kind === 'version') {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const { config } = action;
  const report = await scanSite({
    urls: config.urls,
    crawl: config.crawl,
    sitemap: config.sitemap,
    maxPages: config.maxPages,
    minViewport: config.minViewport,
    maxViewport: config.maxViewport,
    unit: config.unit,
    rootFontSize: config.rootFontSize,
    tolerance: config.tolerance,
    densities: config.densities,
    selector: config.selector,
    requireAutoFallback: config.requireAutoFallback,
    requireSrcset: config.requireSrcset,
    ...(config.pictureFormatOrder !== undefined ? { pictureFormatOrder: config.pictureFormatOrder } : {}),
  });

  const output = config.json
    ? formatJsonReport(report)
    : formatTerminalReport(report, { check: config.check, quiet: config.quiet });

  process.stdout.write(`${output}\n`);
  return config.check && report.summary.issuesCount > 0 ? 1 : 0;
};

run(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
