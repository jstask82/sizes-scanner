import {
  findRefinementMidpoints,
  fitSizesFromSamples,
  type FittedSegment,
  type WidthSample,
} from './fitSizes.js';
import {
  deriveViewportBoundariesFromSizes,
  deriveWidthsFromSizes,
  prepareSizesAudit,
  type SizeUnit,
} from './sizes.js';

/** Configuration for measuring and auditing a responsive image layout. */
export interface LayoutScanOptions {
  /** Lowest viewport width in CSS pixels included in the sweep. Defaults to `320`. */
  readonly minViewport?: number;
  /** Highest viewport width in CSS pixels included in the sweep. Also caps unbounded `vw` widths. Defaults to `1920`. */
  readonly maxViewport?: number;
  /** Length unit used in generated `suggestedSizes` expressions (`'px'` or `'rem'`). Defaults to `'px'`. */
  readonly unit?: SizeUnit;
  /** Initial browser font size in px used to convert/resolve `rem` and `em` units. Defaults to `16`. */
  readonly rootFontSize?: number;
  /** Maximum audit drift in CSS pixels (default 1). Suggestions use the smaller of this tolerance and 1 CSS pixel. */
  readonly tolerance?: number;
  /** Device pixel ratios used when deriving responsive `suggestedWidths`. Defaults to `[1, 2]`. */
  readonly densities?: readonly number[];
  /** Whether lazy `sizes="auto"` must include an explicit fallback. Defaults to `false`. */
  readonly requireAutoFallback?: boolean;
  /** Treat a missing img or picture source srcset as an audit issue. Defaults to a non-failing warning. */
  readonly requireSrcset?: boolean;
  /** Additional viewport widths in px within `minViewport..maxViewport` to always include in the measurement pass (values outside that range are ignored; e.g. CSS framework breakpoints). Defaults to `[]`. */
  readonly extraViewports?: readonly number[];
  /** Preferred MIME type order for picture sources, or false to disable the warning. */
  readonly pictureFormatOrder?: readonly string[] | false;
}

/** Audit classification for an existing image's `sizes` attribute. */
export type ImageAuditStatus =
  | 'ok'
  | 'drift'
  | 'unreachable'
  | 'invalid'
  | 'missing'
  | 'auto'
  | 'missing-srcset'
  | 'no-sizes';

/** Worst observed difference between rendered image width and predicted `sizes` width at a viewport. */
export interface DriftSample {
  /** Viewport width in CSS pixels where the drift occurred. */
  readonly viewport: number;
  /** Measured content-box width in CSS pixels. */
  readonly renderedWidth: number;
  /** Predicted width evaluated from the image's `sizes` attribute in CSS pixels. */
  readonly predictedWidth: number;
  /** Absolute difference `|renderedWidth - predictedWidth|` in CSS pixels. */
  readonly diff: number;
}

/** Audit result for a single scanned image's existing `sizes` attribute. */
export interface ImageAuditResult {
  /** Summary status of the image's existing `sizes` attribute. */
  readonly status: ImageAuditStatus;
  /** Human-readable audit issues (empty when passing). */
  readonly issues: readonly string[];
  /** Largest absolute drift in px across all measured viewports, if `sizes` was evaluated. */
  readonly maxDrift: number | undefined;
  /** Sample details for the viewport with the largest drift, if `sizes` was evaluated. */
  readonly worstDrift: DriftSample | undefined;
  /** Shadowed or unsatisfiable entries found in the existing `sizes` attribute. */
  readonly unreachableEntries: readonly string[];
}

/** Measurement, synthesized `sizes`/`widths`, and audit result for a single visible image. */
export interface ScannedImage {
  /** Unique CSS path selector for the image element. */
  readonly selector: string;
  /** `src` attribute value of the `<img>` element. */
  readonly src: string;
  /** `alt` attribute value of the `<img>` element. */
  readonly alt: string;
  /** `loading` attribute value (e.g. `'eager'`, `'lazy'`, or `null`). */
  readonly loading: string | null;
  /** Whether the `<img>` (or an enclosing `<picture>` `<source>`) defines a `srcset`. */
  readonly hasSrcset: boolean;
  /** Non-failing observations for this image. */
  readonly warnings: readonly string[];
  /** Existing `sizes` attribute value on the `<img>`, or `null` if absent. */
  readonly currentSizes: string | null;
  /** Synthesized `sizes` attribute; includes `auto` when auditing a lazy image's fallback. */
  readonly suggestedSizes: string;
  /** Maximum 1x rendered CSS pixel width derived from `suggestedSizes`. */
  readonly suggestedMaxWidth: number;
  /** Sorted responsive `srcset` widths derived from `suggestedSizes` and `densities`. */
  readonly suggestedWidths: readonly number[];
  /** Largest absolute fitting error in px between `suggestedSizes` and measured widths. */
  readonly fitMaxError: number;
  /** Fitted piecewise-linear viewport segments backing `suggestedSizes`. */
  readonly segments: readonly FittedSegment[];
  /** Audit result comparing `currentSizes` against the measured widths. */
  readonly audit: ImageAuditResult;
}

/** Preceding `<source>` element inside an enclosing `<picture>`. */
export interface PictureSource {
  readonly srcset: string;
  readonly sizes: string | null;
  readonly media: string | null;
  readonly type?: string | null;
  /** Whether the host browser supports this type. Omitted when support is unknown. */
  readonly typeSupported?: boolean;
}

/** Image metadata read before the viewport sweep. Width measurements use the same id. */
export type LayoutImage = {
  readonly id: string;
  readonly selector: string;
  readonly src: string;
  readonly alt: string;
  readonly loading: string | null;
  readonly hasSrcset: boolean;
  readonly hasWidthSrcset?: boolean;
  readonly pictureSources?: readonly PictureSource[];
  readonly currentSizes: string | null;
};

/** Returns `true` when an HTML `srcset` attribute contains at least one positive width (`w`) descriptor. */
export const hasWidthDescriptorInSrcset = (srcset: string): boolean => {
  let i = 0;
  const len = srcset.length;
  while (i < len) {
    while (i < len && (/[\t\n\f\r ]/.test(srcset[i]!) || srcset[i] === ',')) i++;
    if (i >= len) break;
    const urlStart = i;
    while (i < len && !/[\t\n\f\r ]/.test(srcset[i]!)) i++;
    if (srcset.slice(urlStart, i).endsWith(',')) continue;
    let inParens = false;
    const descStart = i;
    while (i < len) {
      const ch = srcset[i]!;
      if (ch === '(') inParens = true;
      else if (ch === ')') inParens = false;
      else if (ch === ',' && !inParens) break;
      i++;
    }
    const descriptors = srcset
      .slice(descStart, i)
      .trim()
      .split(/[\t\n\f\r ]+/)
      .filter(Boolean);
    if (descriptors.some((d) => /^\d+w$/i.test(d) && Number.parseInt(d, 10) > 0)) {
      return true;
    }
    if (i < len && srcset[i] === ',') i++;
  }
  return false;
};

const COARSE_STEP_PX = 64;
const MAX_REFINEMENT_ROUNDS = 8;

/**
 * Builds the initial sorted list of coarse viewport widths to probe before adaptive binary-search
 * breakpoint refinement.
 *
 * @param minViewport - Lowest viewport width in px.
 * @param maxViewport - Highest viewport width in px.
 * @param extraBoundaries - Additional viewport widths within `minViewport..maxViewport` (values outside that range are ignored; e.g. from existing `sizes` attributes or narrow custom breakpoints).
 */
export const buildInitialViewports = (
  minViewport: number,
  maxViewport: number,
  extraBoundaries: readonly number[] = [],
): readonly number[] => {
  const stepCount = Math.floor((maxViewport - minViewport) / COARSE_STEP_PX);
  const gridPoints = Array.from({ length: stepCount + 1 }, (_, i) => minViewport + i * COARSE_STEP_PX);
  const clampedExtra = extraBoundaries.filter((bp) => bp >= minViewport && bp <= maxViewport);
  return [...new Set([minViewport, maxViewport, ...gridPoints, ...clampedExtra])].toSorted(
    (a, b) => a - b,
  );
};

export const resolveLayoutConfig = (options: LayoutScanOptions): Required<LayoutScanOptions> => {
  const minViewport = options.minViewport ?? 320;
  const maxViewport = options.maxViewport ?? 1920;
  const rootFontSize = options.rootFontSize ?? 16;
  const tolerance = options.tolerance ?? 1;
  const densities = options.densities ?? [1, 2];
  const extraViewports = options.extraViewports ?? [];
  const pictureFormatOrder = options.pictureFormatOrder === false
    ? false
    : (options.pictureFormatOrder ?? ['image/heic', 'image/avif', 'image/webp'])
        .map((type) => type.trim().toLowerCase());

  if (!Number.isFinite(minViewport) || minViewport <= 0) {
    throw new Error(`minViewport must be a positive finite number (received ${minViewport})`);
  }
  if (!Number.isFinite(maxViewport) || maxViewport <= 0) {
    throw new Error(`maxViewport must be a positive finite number (received ${maxViewport})`);
  }
  if (minViewport > maxViewport) {
    throw new Error(`minViewport (${minViewport}) must not exceed maxViewport (${maxViewport})`);
  }
  if (!Number.isFinite(rootFontSize) || rootFontSize <= 0) {
    throw new Error(`rootFontSize must be a positive finite number (received ${rootFontSize})`);
  }
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error(`tolerance must be a non-negative finite number (received ${tolerance})`);
  }
  if (densities.length === 0 || densities.some((d) => !Number.isFinite(d) || d <= 0)) {
    throw new Error('densities must contain at least one positive finite number');
  }
  if (extraViewports.some((vp) => !Number.isFinite(vp) || vp <= 0)) {
    throw new Error('extraViewports must contain only positive finite numbers');
  }
  if (pictureFormatOrder !== false &&
      (pictureFormatOrder.length === 0 ||
        pictureFormatOrder.some((type) => !/^image\/[a-z0-9!#$&^_.+-]+$/.test(type)) ||
        new Set(pictureFormatOrder).size !== pictureFormatOrder.length)) {
    throw new Error('pictureFormatOrder must contain unique image MIME types, or be false');
  }

  return {
    minViewport,
    maxViewport,
    unit: options.unit ?? 'px',
    rootFontSize,
    tolerance,
    densities,
    requireAutoFallback: options.requireAutoFallback ?? false,
    requireSrcset: options.requireSrcset ?? false,
    extraViewports,
    pictureFormatOrder,
  };
};

type AuditSample = WidthSample & { readonly matchingQueries: ReadonlySet<string> };
type PreparedAudit = ReturnType<typeof prepareSizesAudit> | Error;

const AUTO_SIZES_PREFIX = /^auto\s*(?:,|$)/i;
const hasAutoSizesPrefix = (sizes: string) => AUTO_SIZES_PREFIX.test(sizes.trim());
const explicitSizes = (sizes: string) => sizes.trim().replace(AUTO_SIZES_PREFIX, '').trim();

type SingleSizesCheck =
  | { readonly kind: 'auto' }
  | { readonly kind: 'missing-auto-fallback' }
  | { readonly kind: 'invalid'; readonly issue: string }
  | {
      readonly kind: 'prepared';
      readonly usesAuto: boolean;
      readonly prepared: ReturnType<typeof prepareSizesAudit>;
    };

const checkSizesAttribute = (
  rawSizes: string,
  isLazy: boolean,
  requireAutoFallback: boolean,
  audits: ReadonlyMap<string, PreparedAudit>,
): SingleSizesCheck => {
  const usesAuto = hasAutoSizesPrefix(rawSizes);
  if (usesAuto && !isLazy) {
    return { kind: 'invalid', issue: 'sizes="auto" requires loading="lazy"' };
  }

  const sizesToAudit = explicitSizes(rawSizes);
  if (usesAuto && !sizesToAudit) {
    return requireAutoFallback ? { kind: 'missing-auto-fallback' } : { kind: 'auto' };
  }

  const prepared = audits.get(sizesToAudit);
  if (!prepared) {
    return { kind: 'invalid', issue: `Invalid sizes attribute: "${rawSizes}"` };
  }
  if (prepared instanceof Error) {
    return {
      kind: 'invalid',
      issue: `Invalid ${usesAuto ? 'sizes fallback' : 'sizes attribute'}: ${prepared.message}`,
    };
  }
  return { kind: 'prepared', usesAuto, prepared };
};

const auditExistingSizes = (
  image: LayoutImage,
  visibleSamples: readonly AuditSample[],
  audits: ReadonlyMap<string, PreparedAudit>,
  {
    tolerance,
    requireAutoFallback,
  }: Pick<Required<LayoutScanOptions>, 'tolerance' | 'requireAutoFallback'>,
): ImageAuditResult => {
  const { currentSizes, hasSrcset } = image;
  const imgSizes = currentSizes?.trim() ? currentSizes : null;
  const imgHasWidthSrcset = image.hasWidthSrcset ?? (image.pictureSources ? false : hasSrcset);
  const pictureSources = (image.pictureSources ?? []).filter((source) => source.typeSupported !== false);
  const widthSources = pictureSources.filter((source) => hasWidthDescriptorInSrcset(source.srcset));

  const missingImgSizes = imgHasWidthSrcset && !imgSizes;
  const missingSourceSizes = widthSources.some((source) => !source.sizes?.trim() && !imgSizes);
  if (missingImgSizes || missingSourceSizes) {
    return {
      status: 'missing',
      issues: ['Image has srcset without a sizes attribute'],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  const distinctSizes = [
    ...new Set([
      ...(imgSizes ? [imgSizes] : []),
      ...widthSources.map((s) => s.sizes?.trim()).filter((s): s is string => Boolean(s)),
    ]),
  ];

  if (distinctSizes.length === 0) {
    return {
      status: 'no-sizes',
      issues: [],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  const isLazy = image.loading?.toLowerCase() === 'lazy';
  const checks = new Map(
    distinctSizes.map((raw) => [raw, checkSizesAttribute(raw, isLazy, requireAutoFallback, audits)]),
  );

  for (const check of checks.values()) {
    if (check.kind === 'invalid') {
      return {
        status: 'invalid',
        issues: [check.issue],
        maxDrift: undefined,
        worstDrift: undefined,
        unreachableEntries: [],
      };
    }
  }

  for (const check of checks.values()) {
    if (check.kind === 'missing-auto-fallback') {
      return {
        status: 'missing',
        issues: ['Missing explicit sizes fallback after auto'],
        maxDrift: undefined,
        worstDrift: undefined,
        unreachableEntries: [],
      };
    }
  }

  if ([...checks.values()].every((check) => check.kind === 'auto')) {
    return {
      status: 'auto',
      issues: [],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  const unreachableEntries = [
    ...new Set(
      [...checks.values()].flatMap((check) =>
        check.kind === 'prepared' ? check.prepared.unreachableEntries : [],
      ),
    ),
  ];
  const unreachableIssues =
    unreachableEntries.length > 0
      ? [`Unreachable sizes entries: ${unreachableEntries.join(', ')}`]
      : [];

  let worstDrift: DriftSample | undefined;
  let activeUsesAuto = false;
  try {
    worstDrift = visibleSamples.reduce<DriftSample | undefined>(
      (worst, { viewport, width, matchingQueries }) => {
        const activeSource = pictureSources.find(
          (source) => !source.media || matchingQueries.has(source.media),
        );
        let activeSizes: string | null;
        if (activeSource) {
          if (!hasWidthDescriptorInSrcset(activeSource.srcset) && !activeSource.sizes?.trim()) {
            return worst;
          }
          activeSizes = activeSource.sizes?.trim() || imgSizes;
        } else {
          activeSizes = imgSizes;
        }
        if (!activeSizes) return worst;
        const check = checks.get(activeSizes);
        if (!check || check.kind !== 'prepared') return worst;
        activeUsesAuto = check.usesAuto;
        const predictedWidth = check.prepared.evaluate(viewport, matchingQueries);
        const diff = Math.abs(width - predictedWidth);
        if (!worst || diff > worst.diff) {
          return { viewport, renderedWidth: width, predictedWidth, diff };
        }
        return worst;
      },
      undefined,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'invalid',
      issues: [`Invalid ${activeUsesAuto ? 'sizes fallback' : 'sizes attribute'}: ${message}`],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  const maxDrift = worstDrift?.diff;
  const driftIssues =
    worstDrift && worstDrift.diff > tolerance
      ? [
          `Max drift ${worstDrift.diff.toFixed(1)}px at ${worstDrift.viewport}px viewport (rendered ${worstDrift.renderedWidth.toFixed(1)}px vs sizes ${worstDrift.predictedWidth.toFixed(1)}px)`,
        ]
      : [];

  const issues = [...unreachableIssues, ...driftIssues];
  const status: ImageAuditStatus =
    unreachableIssues.length > 0 ? 'unreachable' : driftIssues.length > 0 ? 'drift' : 'ok';

  return { status, issues, maxDrift, worstDrift, unreachableEntries };
};

type ViewportMeasurement = {
  readonly widths: ReadonlyMap<string, number>;
  readonly matchingQueries: ReadonlySet<string>;
  readonly discoveredImages?: readonly LayoutImage[];
};
type MeasureWidths = (viewport: number, queries: readonly string[]) => ViewportMeasurement | Promise<ViewportMeasurement>;

const pictureWarnings = (
  image: LayoutImage,
  formatOrder: readonly string[] | false,
): string[] => {
  const groups = new Map<string, PictureSource[]>();
  for (const source of image.pictureSources ?? []) {
    const media = source.media?.trim().toLowerCase().replace(/\s+/g, ' ') || 'all';
    const group = groups.get(media) ?? [];
    group.push(source);
    groups.set(media, group);
  }

  const warnings: string[] = [];
  for (const [media, sources] of groups) {
    const sizes = new Set(sources
      .filter((source) => hasWidthDescriptorInSrcset(source.srcset))
      .map((source) => (source.sizes?.trim() || image.currentSizes?.trim() || '100vw')
        .replace(/\s+/g, ' ')));
    if (sizes.size > 1) {
      warnings.push(`Picture sources with media "${media}" have different sizes values: ${[...sizes].join(' | ')}`);
    }

    if (formatOrder !== false) {
      let previousRank = -1;
      for (const source of sources) {
        const rank = formatOrder.indexOf(source.type?.trim().toLowerCase() ?? '');
        if (rank < 0) continue;
        if (rank < previousRank) {
          warnings.push(`Picture sources with media "${media}" differ from the preferred format order: ${formatOrder.join(', ')}`);
          break;
        }
        previousRank = rank;
      }
    }
  }
  return warnings;
};

/** Scan image layouts using the host's viewport measurement function, in a browser or in Playwright. */
export const scanImageLayout = async (
  rawImages: readonly LayoutImage[],
  measureWidths: MeasureWidths,
  options: LayoutScanOptions = {},
): Promise<{ readonly images: readonly ScannedImage[]; readonly measuredViewports: readonly number[] }> => {
  const config = resolveLayoutConfig(options);
  const audits = new Map<string, PreparedAudit>();
  const queries = new Set<string>();
  const boundaries = [...config.extraViewports];
  const registerSizes = (rawSizes: string | null | undefined): readonly number[] => {
    const sizes = explicitSizes(rawSizes ?? '');
    if (!sizes) return [];
    const existing = audits.get(sizes);
    if (existing) {
      return existing instanceof Error ? [] : existing.boundaries;
    }
    try {
      const prepared = prepareSizesAudit(sizes, config.rootFontSize);
      audits.set(sizes, prepared);
      for (const query of prepared.queries) queries.add(query);
      return prepared.boundaries;
    } catch (error) {
      audits.set(sizes, error instanceof Error ? error : new Error(String(error)));
      return [];
    }
  };

  const registerImageMetadata = ({ currentSizes, pictureSources }: LayoutImage): readonly number[] => {
    const addedBoundaries: number[] = [...registerSizes(currentSizes)];
    for (const source of pictureSources ?? []) {
      if (hasWidthDescriptorInSrcset(source.srcset) || source.sizes?.trim()) {
        addedBoundaries.push(...registerSizes(source.sizes));
      }
      if (source.media) {
        queries.add(source.media);
        try {
          addedBoundaries.push(
            ...deriveViewportBoundariesFromSizes(`${source.media} 1px, 1px`, {
              rootFontSize: config.rootFontSize,
            }),
          );
        } catch {
          // Non-condition media queries (e.g. "screen and ...") are still evaluated via matchMedia.
        }
      }
    }
    return addedBoundaries;
  };

  for (const image of rawImages) {
    boundaries.push(...registerImageMetadata(image));
  }
  const orderedImages: LayoutImage[] = [...rawImages];
  const samplesById = new Map<string, AuditSample[]>(rawImages.map(({ id }) => [id, []]));
  const measuredHistory: { readonly viewport: number; readonly matchingQueries: ReadonlySet<string> }[] = [];
  const measuredViewports = new Set<number>();
  let viewports = buildInitialViewports(config.minViewport, config.maxViewport, boundaries);

  for (let round = 0; round <= MAX_REFINEMENT_ROUNDS && viewports.length > 0; round++) {
    const dynamicBoundaries: number[] = [];
    for (const viewport of viewports) {
      const prevQueryCount = queries.size;
      let measurement = await measureWidths(viewport, [...queries]);
      for (const discovered of measurement.discoveredImages ?? []) {
        if (samplesById.has(discovered.id)) continue;
        orderedImages.push(discovered);
        dynamicBoundaries.push(...registerImageMetadata(discovered));
        samplesById.set(
          discovered.id,
          measuredHistory.map((prev) => ({
            viewport: prev.viewport,
            width: 0,
            matchingQueries: prev.matchingQueries,
          })),
        );
      }
      if (queries.size > prevQueryCount) {
        measurement = await measureWidths(viewport, [...queries]);
      }
      const { widths, matchingQueries } = measurement;
      measuredViewports.add(viewport);
      measuredHistory.push({ viewport, matchingQueries });
      for (const [id, samples] of samplesById) {
        samples.push({ viewport, width: widths.get(id) ?? 0, matchingQueries });
      }
    }

    for (const samples of samplesById.values()) {
      samples.sort((a, b) => a.viewport - b.viewport);
    }
    const clampedDynamic = dynamicBoundaries.filter(
      (bp) => bp >= config.minViewport && bp <= config.maxViewport,
    );
    const midpoints = [...samplesById.values()].flatMap((samples) => findRefinementMidpoints(samples, 0.15));
    viewports = [...new Set([...clampedDynamic, ...midpoints])]
      .filter((vp) => !measuredViewports.has(vp))
      .sort((a, b) => a - b);
  }

  const images = orderedImages.flatMap((rawImage): readonly ScannedImage[] => {
    const allSamples = samplesById.get(rawImage.id) ?? [];
    const visibleSamples = allSamples.filter((sample) => sample.width > 0);
    if (visibleSamples.length === 0) return [];

    const visibleMinViewport = visibleSamples[0]!.viewport;
    const visibleMaxViewport = visibleSamples.at(-1)!.viewport;

    const fit = fitSizesFromSamples(visibleSamples, {
      unit: config.unit,
      rootFontSize: config.rootFontSize,
      tolerance: Math.min(config.tolerance, 1),
    });

    const suggestedMaxWidth = Math.max(...deriveWidthsFromSizes(fit.sizes, {
      rootFontSize: config.rootFontSize,
      minViewport: visibleMinViewport,
      maxViewport: visibleMaxViewport,
      densities: [1],
    }));

    const suggestedWidths = deriveWidthsFromSizes(fit.sizes, {
      rootFontSize: config.rootFontSize,
      minViewport: visibleMinViewport,
      maxViewport: visibleMaxViewport,
      densities: config.densities,
    });

    const sizesAudit = auditExistingSizes(rawImage, visibleSamples, audits, config);
    const audit: ImageAuditResult = config.requireSrcset && !rawImage.hasSrcset
      ? {
          ...sizesAudit,
          status: sizesAudit.issues.length ? sizesAudit.status : 'missing-srcset',
          issues: [...sizesAudit.issues, 'No srcset found on image or picture sources'],
        }
      : sizesAudit;

    return [
      {
        selector: rawImage.selector,
        src: rawImage.src,
        alt: rawImage.alt,
        loading: rawImage.loading,
        hasSrcset: rawImage.hasSrcset,
        warnings: [
          ...(!rawImage.hasSrcset && !config.requireSrcset
            ? ['No srcset found on image or picture sources']
            : []),
          ...pictureWarnings(rawImage, config.pictureFormatOrder),
        ],
        currentSizes: rawImage.currentSizes,
        suggestedSizes: rawImage.loading?.toLowerCase() === 'lazy' && hasAutoSizesPrefix(rawImage.currentSizes ?? '')
          ? `auto, ${fit.sizes}`
          : fit.sizes,
        suggestedMaxWidth,
        suggestedWidths,
        fitMaxError: fit.maxError,
        segments: fit.segments,
        audit,
      },
    ];
  });

  return { images, measuredViewports: [...measuredViewports].sort((a, b) => a - b) };
};
