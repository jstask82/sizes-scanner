import {
  findRefinementMidpoints,
  fitSizesFromSamples,
  type FittedSegment,
  type WidthSample,
} from './fitSizes.js';
import {
  deriveMaxWidthFromSizes,
  deriveViewportBoundariesFromSizes,
  deriveWidthsFromSizes,
  evaluateSizesAtViewport,
  findUnreachableSizeEntries,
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
  /** Maximum allowed difference in CSS pixels between rendered width and `sizes` evaluation before reporting drift. Defaults to `1`. */
  readonly tolerance?: number;
  /** Device pixel ratios used when deriving responsive `suggestedWidths`. Defaults to `[1, 2]`. */
  readonly densities?: readonly number[];
  /** Whether lazy `sizes="auto"` must include an explicit fallback. Defaults to `false`. */
  readonly requireAutoFallback?: boolean;
  /** Report images without an img or picture source srcset. Defaults to false. */
  readonly requireSrcset?: boolean;
  /** Additional viewport widths in px to always include in the measurement pass (e.g. CSS framework breakpoints). Defaults to `[]`. */
  readonly extraViewports?: readonly number[];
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
  /** Measured `getBoundingClientRect().width` in CSS pixels. */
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

/** Image metadata read before the viewport sweep. Width measurements use the same id. */
export type LayoutImage = {
  readonly id: string;
  readonly selector: string;
  readonly src: string;
  readonly alt: string;
  readonly loading: string | null;
  readonly hasSrcset: boolean;
  readonly currentSizes: string | null;
};

const COARSE_STEP_PX = 64;
const MAX_REFINEMENT_ROUNDS = 8;

/**
 * Builds the initial sorted list of coarse viewport widths to probe before adaptive binary-search
 * breakpoint refinement.
 *
 * @param minViewport - Lowest viewport width in px.
 * @param maxViewport - Highest viewport width in px.
 * @param extraBoundaries - Additional viewport widths (e.g. from existing `sizes` attributes or narrow custom breakpoints).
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

export const resolveLayoutConfig = (options: LayoutScanOptions): Required<LayoutScanOptions> => ({
  minViewport: options.minViewport ?? 320,
  maxViewport: options.maxViewport ?? 1920,
  unit: options.unit ?? 'px',
  rootFontSize: options.rootFontSize ?? 16,
  tolerance: options.tolerance ?? 1,
  densities: options.densities ?? [1, 2],
  requireAutoFallback: options.requireAutoFallback ?? false,
  requireSrcset: options.requireSrcset ?? false,
  extraViewports: options.extraViewports ?? [],
});

const auditExistingSizes = (
  image: LayoutImage,
  visibleSamples: readonly WidthSample[],
  {
    rootFontSize,
    tolerance,
    requireAutoFallback,
  }: { readonly rootFontSize: number; readonly tolerance: number; readonly requireAutoFallback: boolean },
): ImageAuditResult => {
  const { currentSizes, hasSrcset } = image;
  if (!currentSizes || currentSizes.trim() === '') {
    return hasSrcset
      ? {
          status: 'missing',
          issues: ['Image has srcset without a sizes attribute'],
          maxDrift: undefined,
          worstDrift: undefined,
          unreachableEntries: [],
        }
      : {
          status: 'no-sizes',
          issues: [],
          maxDrift: undefined,
          worstDrift: undefined,
          unreachableEntries: [],
        };
  }

  const normalizedSizes = currentSizes.trim().toLowerCase();
  const usesAuto = normalizedSizes === 'auto' || normalizedSizes.startsWith('auto,');
  if (usesAuto && image.loading?.toLowerCase() !== 'lazy') {
    return {
      status: 'invalid',
      issues: ['sizes="auto" requires loading="lazy"'],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  const sizesToAudit = usesAuto ? currentSizes.trim().slice(5).trim() : currentSizes;
  if (usesAuto && !sizesToAudit && !requireAutoFallback) {
    return {
      status: 'auto',
      issues: [],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  if (usesAuto && !sizesToAudit) {
    return {
      status: 'missing',
      issues: ['Missing explicit sizes fallback after auto'],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }

  try {
    const unreachableEntries = findUnreachableSizeEntries(sizesToAudit, { rootFontSize });
    const unreachableIssues =
      unreachableEntries.length > 0
        ? [`Unreachable sizes entries: ${unreachableEntries.join(', ')}`]
        : [];

    const worstDrift = visibleSamples.reduce<DriftSample | undefined>((worst, { viewport, width }) => {
      const predictedWidth = evaluateSizesAtViewport(sizesToAudit, viewport, { rootFontSize });
      const diff = Math.abs(width - predictedWidth);
      if (!worst || diff > worst.diff) {
        return { viewport, renderedWidth: width, predictedWidth, diff };
      }
      return worst;
    }, undefined);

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
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'invalid',
      issues: [`Invalid ${usesAuto ? 'sizes fallback' : 'sizes attribute'}: ${message}`],
      maxDrift: undefined,
      worstDrift: undefined,
      unreachableEntries: [],
    };
  }
};

const extractExistingBoundaries = (
  images: readonly LayoutImage[],
  rootFontSize: number,
): readonly number[] =>
  images.flatMap(({ currentSizes }) => {
    if (!currentSizes) return [];
    const trimmed = currentSizes.trim();
    const sizes = /^auto(?:,|$)/i.test(trimmed) ? trimmed.slice(5).trim() : trimmed;
    if (!sizes) return [];
    try {
      return deriveViewportBoundariesFromSizes(sizes, { rootFontSize });
    } catch {
      return [];
    }
  });

type MeasureWidths = (viewport: number) => ReadonlyMap<string, number> | Promise<ReadonlyMap<string, number>>;

/** Scan image layouts using the host's viewport measurement function, in a browser or in Playwright. */
export const scanImageLayout = async (
  rawImages: readonly LayoutImage[],
  measureWidths: MeasureWidths,
  options: LayoutScanOptions = {},
): Promise<{ readonly images: readonly ScannedImage[]; readonly measuredViewports: readonly number[] }> => {
  const config = resolveLayoutConfig(options);
  const samplesById = new Map<string, WidthSample[]>(rawImages.map(({ id }) => [id, []]));
  const measuredViewports = new Set<number>();
  let viewports = buildInitialViewports(config.minViewport, config.maxViewport, [
    ...config.extraViewports,
    ...extractExistingBoundaries(rawImages, config.rootFontSize),
  ]);

  for (let round = 0; round <= MAX_REFINEMENT_ROUNDS && viewports.length > 0; round++) {
    for (const viewport of viewports) {
      const widths = await measureWidths(viewport);
      measuredViewports.add(viewport);
      for (const [id, samples] of samplesById) {
        samples.push({ viewport, width: widths.get(id) ?? 0 });
      }
    }

    for (const samples of samplesById.values()) {
      samples.sort((a, b) => a.viewport - b.viewport);
    }
    const midpoints = [...samplesById.values()].flatMap((samples) => findRefinementMidpoints(samples, 0.15));
    viewports = [...new Set(midpoints)].filter((vp) => !measuredViewports.has(vp)).sort((a, b) => a - b);
  }

  const images = rawImages.flatMap((rawImage): readonly ScannedImage[] => {
    const allSamples = samplesById.get(rawImage.id) ?? [];
    const visibleSamples = allSamples.filter((sample) => sample.width > 0);
    if (visibleSamples.length === 0) return [];

    const fit = fitSizesFromSamples(visibleSamples, {
      unit: config.unit,
      rootFontSize: config.rootFontSize,
      tolerance: Math.min(config.tolerance, 1.5),
    });

    const suggestedMaxWidth = deriveMaxWidthFromSizes(fit.sizes, {
      rootFontSize: config.rootFontSize,
      maxViewport: config.maxViewport,
    });

    const suggestedWidths = deriveWidthsFromSizes(fit.sizes, {
      rootFontSize: config.rootFontSize,
      minViewport: config.minViewport,
      maxViewport: config.maxViewport,
      densities: config.densities,
    });

    const sizesAudit = auditExistingSizes(rawImage, visibleSamples, {
      rootFontSize: config.rootFontSize,
      tolerance: config.tolerance,
      requireAutoFallback: config.requireAutoFallback,
    });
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
        warnings: !rawImage.hasSrcset && !config.requireSrcset
          ? ['No srcset found on image or picture sources']
          : [],
        currentSizes: rawImage.currentSizes,
        suggestedSizes: rawImage.loading?.toLowerCase() === 'lazy' && /^auto(?:,|$)/i.test(rawImage.currentSizes?.trim() ?? '')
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
