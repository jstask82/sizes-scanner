export {
  deriveMaxWidthFromSizes,
  deriveViewportBoundariesFromSizes,
  deriveWidthsFromSizes,
  evaluateSizesAtViewport,
  findUnreachableSizeEntries,
  type DeriveWidthsOptions,
  type SizeUnit,
  type SizesOptions,
} from './sizes.js';

export {
  evaluateFormula,
  findRefinementMidpoints,
  fitSizesFromSamples,
  formatFormula,
  type FitSizesOptions,
  type FitSizesResult,
  type FittedSegment,
  type LinearFormula,
  type WidthSample,
} from './fitSizes.js';

export {
  fetchSitemapUrls,
  filterSameOriginLinks,
  normalizePageUrl,
  parseSitemapXml,
  type ParsedSitemap,
} from './crawl.js';

export {
  hasWidthDescriptorInSrcset,
  scanImageLayout,
  type LayoutImage,
  type LayoutScanOptions,
  type PictureSource,
} from './layout.js';

export {
  buildInitialViewports,
  scanPage,
  scanSite,
  type DriftSample,
  type ImageAuditResult,
  type ImageAuditStatus,
  type PlaywrightPage,
  type ScanOptions,
  type ScanPageOptions,
  type ScanReport,
  type ScanSummary,
  type ScannedImage,
  type ScannedPage,
} from './scanner.js';

export {
  formatJsonReport,
  formatPageIssues,
  formatTerminalReport,
  type FormatReportOptions,
} from './report.js';

export { sizesMatchers, type PlaywrightMatcherResult } from './playwright.js';
