import type { SizeUnit } from './sizes.js';

/** A single measured `(viewport, renderedWidth)` observation in CSS pixels. */
export interface WidthSample {
  /** Viewport width in CSS pixels. */
  readonly viewport: number;
  /** Rendered image width in CSS pixels (`0` when hidden). */
  readonly width: number;
}

/** Options controlling piecewise-linear `sizes` synthesis in {@link fitSizesFromSamples}. */
export interface FitSizesOptions {
  /** Length unit used in emitted CSS expressions (`'px'` or `'rem'`). Defaults to `'px'`. */
  readonly unit?: SizeUnit;
  /** Initial browser font size in px used when formatting `'rem'` values. Defaults to `16`. */
  readonly rootFontSize?: number;
  /** Maximum allowed residual error in CSS pixels when fitting a linear segment. Defaults to `1`. */
  readonly tolerance?: number;
}

/** Normalized linear width formula for a single viewport segment. */
export type LinearFormula =
  | { readonly kind: 'constant'; readonly px: number }
  | { readonly kind: 'vw'; readonly vwPercent: number; readonly offsetPx: number }
  | {
      readonly kind: 'fraction';
      readonly numerator: number;
      readonly denominator: number;
      readonly totalOffsetPx: number;
    };

/** A single fitted viewport interval and its synthesized CSS expression. */
export interface FittedSegment {
  /** Lowest measured viewport width belonging to this segment. */
  readonly startViewport: number;
  /** Highest measured viewport width belonging to this segment. */
  readonly endViewport: number;
  /** Underlying linear width formula. */
  readonly formula: LinearFormula;
  /** Serialized CSS length expression (e.g. `560px`, `45vw`, `calc((100vw - 128px) / 3)`). */
  readonly cssExpression: string;
  /** Maximum absolute fitting error in px across samples in this segment. */
  readonly maxError: number;
}

/** Result of fitting a `sizes` attribute to measured image widths. */
export interface FitSizesResult {
  /** Complete synthesized HTML `sizes` attribute string in descending `min-width` order. */
  readonly sizes: string;
  /** Fitted segments ordered from lowest viewport to highest. */
  readonly segments: readonly FittedSegment[];
  /** Maximum absolute fitting error in px across all segments. */
  readonly maxError: number;
}

type CandidateFit = {
  readonly formula: LinearFormula;
  readonly maxError: number;
  readonly sse: number;
  readonly complexity: number;
};

type DpEntry = {
  readonly segmentCount: number;
  readonly totalComplexity: number;
  readonly totalSse: number;
  readonly segments: readonly {
    readonly startIndex: number;
    readonly endIndex: number;
    readonly fit: CandidateFit;
  }[];
};

const CLEAN_VW_PERCENTS: readonly number[] = [
  100, 50, 25, 75, 20, 40, 60, 80, 10, 15, 30, 35, 45, 55, 65, 70, 85, 90, 95, 12.5, 37.5, 62.5,
  87.5,
];

const CLEAN_FRACTIONS: readonly (readonly [numerator: number, denominator: number])[] = [
  [1, 3],
  [2, 3],
  [1, 6],
  [5, 6],
  [1, 7],
  [1, 9],
  [1, 12],
  [5, 12],
  [7, 12],
  [11, 12],
];

const roundTo = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
};

const formatNumber = (value: number): string => {
  const rounded = roundTo(value, 4);
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
};

const formatLength = (px: number, unit: SizeUnit, rootFontSize: number): string =>
  unit === 'rem' ? `${formatNumber(px / rootFontSize)}rem` : `${formatNumber(px)}px`;

/** Serializes a {@link LinearFormula} into a clean CSS `<source-size-value>` expression. */
export const formatFormula = (
  formula: LinearFormula,
  unit: SizeUnit = 'px',
  rootFontSize = 16,
): string => {
  switch (formula.kind) {
    case 'constant':
      return formatLength(formula.px, unit, rootFontSize);
    case 'vw': {
      const vwPart = `${formatNumber(formula.vwPercent)}vw`;
      if (formula.offsetPx === 0) return vwPart;
      if (formula.vwPercent < 0 && formula.offsetPx > 0) {
        return `calc(${formatLength(formula.offsetPx, unit, rootFontSize)} - ${formatNumber(Math.abs(formula.vwPercent))}vw)`;
      }
      const sign = formula.offsetPx < 0 ? '-' : '+';
      return `calc(${vwPart} ${sign} ${formatLength(Math.abs(formula.offsetPx), unit, rootFontSize)})`;
    }
    case 'fraction': {
      const vwPart = `${formula.numerator * 100}vw`;
      if (formula.totalOffsetPx === 0) {
        return `calc(${vwPart} / ${formula.denominator})`;
      }
      const sign = formula.totalOffsetPx < 0 ? '-' : '+';
      return `calc((${vwPart} ${sign} ${formatLength(Math.abs(formula.totalOffsetPx), unit, rootFontSize)}) / ${formula.denominator})`;
    }
  }
};

/** Evaluates a {@link LinearFormula} at a given viewport width in CSS pixels. */
export const evaluateFormula = (formula: LinearFormula, viewport: number): number => {
  switch (formula.kind) {
    case 'constant':
      return formula.px;
    case 'vw':
      return (formula.vwPercent / 100) * viewport + formula.offsetPx;
    case 'fraction':
      return (formula.numerator * viewport + formula.totalOffsetPx) / formula.denominator;
  }
};

const scoreFormula = (
  slice: readonly WidthSample[],
  formula: LinearFormula,
  complexity: number,
  tolerance: number,
): CandidateFit | undefined => {
  const { maxError, sse } = slice.reduce(
    (acc, { viewport, width }) => {
      const err = Math.abs(width - evaluateFormula(formula, viewport));
      return { maxError: Math.max(acc.maxError, err), sse: acc.sse + err * err };
    },
    { maxError: 0, sse: 0 },
  );
  return maxError <= tolerance ? { formula, maxError, sse, complexity } : undefined;
};

const computeOls = (
  slice: readonly WidthSample[],
): { readonly slope: number; readonly intercept: number } | undefined => {
  if (slice.length < 2) return undefined;
  const n = slice.length;
  const meanV = slice.reduce((sum, s) => sum + s.viewport, 0) / n;
  const meanW = slice.reduce((sum, s) => sum + s.width, 0) / n;
  const { cov, varV } = slice.reduce(
    (acc, s) => {
      const dv = s.viewport - meanV;
      return { cov: acc.cov + dv * (s.width - meanW), varV: acc.varV + dv * dv };
    },
    { cov: 0, varV: 0 },
  );
  if (varV === 0) return undefined;
  const slope = cov / varV;
  return { slope, intercept: meanW - slope * meanV };
};

const betterFit = (a: CandidateFit, b: CandidateFit): CandidateFit => {
  if (a.complexity !== b.complexity) return a.complexity < b.complexity ? a : b;
  if (Math.abs(a.sse - b.sse) > 1e-6) return a.sse < b.sse ? a : b;
  return a.maxError <= b.maxError ? a : b;
};

const fitLinearSegment = (
  slice: readonly WidthSample[],
  tolerance: number,
): CandidateFit | undefined => {
  if (slice.length === 0) return undefined;

  const meanW = slice.reduce((sum, s) => sum + s.width, 0) / slice.length;
  const constantSpecs: readonly (readonly [px: number, complexity: number])[] = [
    [Math.round(meanW), 0],
    [Math.round(meanW * 2) / 2, 0.5],
    [roundTo(meanW, 2), 0.75],
    [roundTo(meanW, 4), 0.9],
    ...(slice.length === 1 && slice[0] ? ([[slice[0].width, 0.95]] as const) : []),
  ];
  const constantCandidates = constantSpecs
    .map(([px, complexity]) => scoreFormula(slice, { kind: 'constant', px }, complexity, tolerance))
    .filter((fit): fit is CandidateFit => fit !== undefined);

  const ols = computeOls(slice);
  if (!ols) {
    return constantCandidates.reduce<CandidateFit | undefined>(
      (best, fit) => (best ? betterFit(best, fit) : fit),
      undefined,
    );
  }

  const allowNegativeSlope = slice.length >= 3 && ols.slope < 0 && ols.slope >= -1;
  const roundedIntVw = Math.round(ols.slope * 100);
  const vwPercents = [
    ...new Set([
      ...(ols.slope >= 0 ? CLEAN_VW_PERCENTS : []),
      ...(allowNegativeSlope ? CLEAN_VW_PERCENTS.map((p) => -p) : []),
      ...(roundedIntVw > 0 && roundedIntVw <= 100 ? [roundedIntVw] : []),
      ...(allowNegativeSlope && roundedIntVw < 0 && roundedIntVw >= -100 ? [roundedIntVw] : []),
    ]),
  ];

  const vwCandidates = vwPercents.flatMap((vwPercent): readonly CandidateFit[] => {
    const slope = vwPercent / 100;
    const meanOffset =
      slice.reduce((sum, s) => sum + (s.width - slope * s.viewport), 0) / slice.length;
    const isStandardPercent = CLEAN_VW_PERCENTS.includes(Math.abs(vwPercent));
    const baseComplexity = isStandardPercent ? 1 : 1.5;

    const zeroFit = scoreFormula(
      slice,
      { kind: 'vw', vwPercent, offsetPx: 0 },
      baseComplexity,
      tolerance,
    );
    const intOffset = Math.round(meanOffset);
    const intFit = scoreFormula(
      slice,
      { kind: 'vw', vwPercent, offsetPx: intOffset },
      baseComplexity + (intOffset === 0 ? 0 : 1),
      tolerance,
    );
    const halfOffset = Math.round(meanOffset * 2) / 2;
    const halfFit =
      halfOffset !== intOffset
        ? scoreFormula(
            slice,
            { kind: 'vw', vwPercent, offsetPx: halfOffset },
            baseComplexity + 1.5,
            tolerance,
          )
        : undefined;
    const fineOffset = roundTo(meanOffset, 2);
    const fineFit =
      fineOffset !== intOffset && fineOffset !== halfOffset
        ? scoreFormula(
            slice,
            { kind: 'vw', vwPercent, offsetPx: fineOffset },
            baseComplexity + 1.75,
            tolerance,
          )
        : undefined;

    return [zeroFit, intFit, halfFit, fineFit].filter(
      (fit): fit is CandidateFit => fit !== undefined,
    );
  });

  const fractionCandidates = CLEAN_FRACTIONS.flatMap(
    ([numerator, denominator]): readonly CandidateFit[] => {
      const slope = numerator / denominator;
      const rawTotalOffset =
        slice.reduce((sum, s) => sum + (s.width - slope * s.viewport) * denominator, 0) /
        slice.length;
      const totalOffsetPx = Math.round(rawTotalOffset);
      const fineTotalOffsetPx = roundTo(rawTotalOffset, 2);
      const zeroFit = scoreFormula(
        slice,
        { kind: 'fraction', numerator, denominator, totalOffsetPx: 0 },
        1.2,
        tolerance,
      );
      const offsetFit = scoreFormula(
        slice,
        { kind: 'fraction', numerator, denominator, totalOffsetPx },
        totalOffsetPx === 0 ? 1.2 : 2.1,
        tolerance,
      );
      const fineOffsetFit =
        fineTotalOffsetPx !== totalOffsetPx
          ? scoreFormula(
              slice,
              { kind: 'fraction', numerator, denominator, totalOffsetPx: fineTotalOffsetPx },
              2.3,
              tolerance,
            )
          : undefined;
      return [zeroFit, offsetFit, fineOffsetFit].filter(
        (fit): fit is CandidateFit => fit !== undefined,
      );
    },
  );

  const generalFit =
    ols.slope > 0 || allowNegativeSlope
      ? (scoreFormula(
          slice,
          {
            kind: 'vw',
            vwPercent: roundTo(ols.slope * 100, 2),
            offsetPx: roundTo(ols.intercept, 1),
          },
          4,
          tolerance,
        ) ??
        scoreFormula(
          slice,
          {
            kind: 'vw',
            vwPercent: roundTo(ols.slope * 100, 4),
            offsetPx: roundTo(ols.intercept, 4),
          },
          4.5,
          tolerance,
        ))
      : undefined;

  const allCandidates = [
    ...constantCandidates,
    ...vwCandidates,
    ...fractionCandidates,
    ...(generalFit ? [generalFit] : []),
  ];

  return allCandidates.reduce<CandidateFit | undefined>(
    (best, fit) => (best ? betterFit(best, fit) : fit),
    undefined,
  );
};

const isBetterDp = (candidate: DpEntry, current: DpEntry): boolean => {
  if (candidate.segmentCount !== current.segmentCount) {
    return candidate.segmentCount < current.segmentCount;
  }
  if (Math.abs(candidate.totalComplexity - current.totalComplexity) > 1e-6) {
    return candidate.totalComplexity < current.totalComplexity;
  }
  if (Math.abs(candidate.totalSse - current.totalSse) > 1e-6) {
    return candidate.totalSse < current.totalSse;
  }
  return false;
};

/**
 * Given sorted `(viewport, width)` samples for a single image, returns midpoint viewports that
 * should be measured next to pinpoint breakpoints to 1px accuracy via adaptive binary search.
 */
export const findRefinementMidpoints = (
  samples: readonly WidthSample[],
  tolerance = 1,
): readonly number[] => {
  if (samples.length < 2) return [];

  const visibilityMidpoints = samples.slice(0, -1).flatMap((curr, idx) => {
    const next = samples[idx + 1];
    if (!next || next.viewport - curr.viewport <= 1) return [];
    const currVisible = curr.width > 0;
    const nextVisible = next.width > 0;
    return currVisible !== nextVisible ? [Math.floor((curr.viewport + next.viewport) / 2)] : [];
  });

  const curvatureMidpoints = samples.slice(1, -1).flatMap((mid, idx) => {
    const prev = samples[idx];
    const next = samples[idx + 2];
    if (!prev || !next) return [];
    if (prev.width <= 0 || mid.width <= 0 || next.width <= 0) return [];
    const span = next.viewport - prev.viewport;
    if (span <= 0) return [];
    const interpolated =
      prev.width + ((next.width - prev.width) * (mid.viewport - prev.viewport)) / span;
    if (Math.abs(mid.width - interpolated) <= tolerance) return [];
    return [
      ...(mid.viewport - prev.viewport > 1 ? [Math.floor((prev.viewport + mid.viewport) / 2)] : []),
      ...(next.viewport - mid.viewport > 1 ? [Math.floor((mid.viewport + next.viewport) / 2)] : []),
    ];
  });

  return [...new Set([...visibilityMidpoints, ...curvatureMidpoints])].toSorted((a, b) => a - b);
};

/**
 * Fits a globally minimal piecewise-linear CSS `sizes` attribute string to sorted `(viewport, width)`
 * measurements of a rendered image.
 */
export const fitSizesFromSamples = (
  rawSamples: readonly WidthSample[],
  { unit = 'px', rootFontSize = 16, tolerance = 1 }: FitSizesOptions = {},
): FitSizesResult => {
  if (!Number.isFinite(rootFontSize) || rootFontSize <= 0) {
    throw new Error(`rootFontSize must be a positive finite number (received ${rootFontSize})`);
  }
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new Error(`tolerance must be a non-negative finite number (received ${tolerance})`);
  }
  const samples = rawSamples
    .filter((sample) => sample.width > 0 && Number.isFinite(sample.width))
    .toSorted((a, b) => a.viewport - b.viewport);

  if (samples.length === 0) {
    throw new Error('Cannot fit sizes attribute without visible width samples');
  }

  const dpTable = samples.reduce<readonly DpEntry[]>((dp, _, endIndex) => {
    const starts = Array.from({ length: endIndex + 1 }, (_, startIndex) => startIndex);
    const bestForEnd = starts.reduce<DpEntry | undefined>((best, startIndex) => {
      const fit = fitLinearSegment(samples.slice(startIndex, endIndex + 1), tolerance);
      if (!fit) return best;

      const prevEntry = startIndex > 0 ? dp[startIndex - 1] : undefined;
      if (startIndex > 0 && !prevEntry) return best;

      const candidate: DpEntry = {
        segmentCount: (prevEntry?.segmentCount ?? 0) + 1,
        totalComplexity: (prevEntry?.totalComplexity ?? 0) + fit.complexity,
        totalSse: (prevEntry?.totalSse ?? 0) + fit.sse,
        segments: [...(prevEntry?.segments ?? []), { startIndex, endIndex, fit }],
      };

      return !best || isBetterDp(candidate, best) ? candidate : best;
    }, undefined);

    if (!bestForEnd) {
      throw new Error(`Failed to segment width samples at index ${endIndex}`);
    }
    return [...dp, bestForEnd];
  }, []);

  const finalDp = dpTable.at(-1);
  if (!finalDp) {
    throw new Error('Failed to compute piecewise linear sizes fit');
  }

  const rawSegments: readonly FittedSegment[] = finalDp.segments.map(
    ({ startIndex, endIndex, fit }) => {
      const startSample = samples[startIndex];
      const endSample = samples[endIndex];
      if (!startSample || !endSample) {
        throw new Error('Invalid segment sample indices');
      }
      return {
        startViewport: startSample.viewport,
        endViewport: endSample.viewport,
        formula: fit.formula,
        cssExpression: formatFormula(fit.formula, unit, rootFontSize),
        maxError: fit.maxError,
      };
    },
  );

  // Pull continuous knee boundaries left by 1px when the new segment already matches exact value
  const segments = rawSegments.reduce<readonly FittedSegment[]>((acc, segment) => {
    const prev = acc.at(-1);
    if (!prev) return [segment];
    const boundarySample = samples.find((s) => s.viewport === prev.endViewport);
    const exactMatchAtPrevEnd =
      boundarySample !== undefined &&
      prev.endViewport > prev.startViewport &&
      Math.abs(evaluateFormula(segment.formula, boundarySample.viewport) - boundarySample.width) <=
        0.05;
    if (!exactMatchAtPrevEnd) return [...acc, segment];
    return [
      ...acc.slice(0, -1),
      { ...prev, endViewport: prev.endViewport - 1 },
      { ...segment, startViewport: boundarySample.viewport },
    ];
  }, []);

  const sizes = segments
    .toReversed()
    .map((segment, reversedIndex) =>
      reversedIndex === segments.length - 1
        ? segment.cssExpression
        : `(min-width: ${segment.startViewport}px) ${segment.cssExpression}`,
    )
    .join(', ');

  const maxError = segments.reduce((best, segment) => Math.max(best, segment.maxError), 0);
  return { sizes, segments, maxError };
};
