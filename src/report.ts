import type { ImageAuditStatus, ScannedImage, ScannedPage, ScanReport } from './scanner.js';

/** Formatting options for {@link formatTerminalReport}. */
export interface FormatReportOptions {
  /** Highlights the summary in red when issues are present (CI check mode). */
  readonly check: boolean;
  /** When `true`, omits pages and images that have no audit issues. */
  readonly quiet: boolean;
  /** Enables ANSI terminal colors. Defaults to `Boolean(process.stdout.isTTY)`. */
  readonly color?: boolean;
}

const ansi = (code: string, text: string, enabled: boolean): string =>
  enabled ? `\x1b[${code}m${text}\x1b[0m` : text;

const formatStatusBadge = (status: ImageAuditStatus, color: boolean): string => {
  switch (status) {
    case 'ok':
      return ansi('32', 'OK', color);
    case 'drift':
      return ansi('31', 'DRIFT', color);
    case 'unreachable':
      return ansi('31', 'UNREACHABLE', color);
    case 'invalid':
      return ansi('31', 'INVALID', color);
    case 'missing':
      return ansi('33', 'MISSING sizes', color);
    case 'missing-srcset':
      return ansi('33', 'MISSING srcset', color);
    case 'auto':
      return ansi('36', 'AUTO', color);
    case 'no-sizes':
      return ansi('90', 'NO sizes', color);
  }
};

const formatImageBlock = (image: ScannedImage, index: number, color: boolean): string => {
  const label = image.alt ? `"${image.alt}"` : image.selector;
  const badge = formatStatusBadge(image.audit.status, color);
  const srcLine = image.src ? `    src:       ${ansi('90', image.src, color)}` : undefined;
  const currentLine =
    image.currentSizes !== null ? `    current:   sizes="${image.currentSizes}"` : undefined;
  const suggestedLine = `    suggested: ${ansi('36', `sizes="${image.suggestedSizes}"`, color)}`;
  const widthsLine = `    widths:    [${image.suggestedWidths.join(', ')}] (max 1x: ${image.suggestedMaxWidth}px, fit err: ${image.fitMaxError.toFixed(2)}px)`;
  const issueLines = image.audit.issues.map(
    (issue) => `    ${ansi('31', `✗ ${issue}`, color)}`,
  );
  const warningLines = image.warnings.map((warning) => `    ${ansi('33', `! ${warning}`, color)}`);

  return [
    `  [${index + 1}] ${ansi('1', label, color)}  ${badge}`,
    srcLine,
    currentLine,
    suggestedLine,
    widthsLine,
    ...warningLines,
    ...issueLines,
  ]
    .filter((line): line is string => line !== undefined)
    .join('\n');
};

const formatPageBlock = (
  page: ScannedPage,
  { quiet, color }: { readonly quiet: boolean; readonly color: boolean },
): string | undefined => {
  const visibleImages = quiet
    ? page.images.filter((img) => img.audit.issues.length > 0)
    : page.images;

  if (quiet && visibleImages.length === 0) return undefined;

  const header = `${ansi('1;4', page.url, color)} ${ansi('90', `(${page.images.length} images, ${page.measuredViewports.length} viewports)`, color)}`;
  if (visibleImages.length === 0) {
    return `${header}\n  ${ansi('90', '(no visible images found)', color)}`;
  }

  return [
    header,
    ...visibleImages.map((image, index) => formatImageBlock(image, index, color)),
  ].join('\n\n');
};

/** Formats only the images with audit issues on a single {@link ScannedPage} (empty string when all pass). */
export const formatPageIssues = (page: ScannedPage, color = false): string =>
  page.images
    .filter((image) => image.audit.issues.length > 0)
    .map((image, index) => formatImageBlock(image, index, color))
    .join('\n\n');

/** Formats a full {@link ScanReport} as a human-readable terminal report. */
export const formatTerminalReport = (
  report: ScanReport,
  {
    check,
    quiet,
    color = typeof process !== 'undefined' && Boolean(process.stdout?.isTTY),
  }: FormatReportOptions,
): string => {
  const pageBlocks = report.pages
    .map((page) => formatPageBlock(page, { quiet, color }))
    .filter((block): block is string => block !== undefined);

  const { pagesScanned, imagesScanned, issuesCount, imagesWithIssues, pageLimitReached } =
    report.summary;
  const summaryColor = check && issuesCount > 0 ? '31' : '32';
  const summaryText = `Scanned ${pagesScanned} page(s), ${imagesScanned} image(s) — ${issuesCount} issue(s) across ${imagesWithIssues} image(s).`;
  const summaryLine = ansi(`1;${summaryColor}`, summaryText, color);
  const limitNotice = pageLimitReached
    ? ansi(
        '33',
        `Note: Reached the ${report.options.maxPages ?? pagesScanned}-page limit; additional pages were skipped. Use --max-pages to scan more.`,
        color,
      )
    : undefined;
  const footer = limitNotice ? `${summaryLine}\n${limitNotice}` : summaryLine;

  return [...pageBlocks, footer].join('\n\n');
};

/** Serializes a {@link ScanReport} as formatted JSON. */
export const formatJsonReport = (report: ScanReport): string => JSON.stringify(report, null, 2);
