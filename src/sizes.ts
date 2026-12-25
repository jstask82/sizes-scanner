import { calc } from '@csstools/css-calc';
import {
  isFunctionNode,
  isSimpleBlockNode,
  isTokenNode,
  isWhiteSpaceOrCommentNode,
  parseCommaSeparatedListOfComponentValues,
  type ComponentValue,
} from '@csstools/css-parser-algorithms';
import {
  isTokenDimension,
  isTokenEOF,
  isTokenNumber,
  isTokenWhiteSpaceOrComment,
  tokenize,
  type CSSToken,
} from '@csstools/css-tokenizer';
import {
  invertComparison,
  isMediaCondition,
  isMediaConditionListWithAnd,
  isMediaConditionListWithOr,
  isMediaFeature,
  isMediaFeatureBoolean,
  isMediaFeaturePlain,
  isMediaFeatureRangeNameValue,
  isMediaFeatureRangeValueName,
  isMediaFeatureRangeValueNameValue,
  isMediaInParens,
  isMediaNot,
  isMediaQueryInvalid,
  isMediaQueryWithType,
  MediaFeatureEQ,
  MediaFeatureGT,
  MediaFeatureLT,
  parseFromTokens,
  type MediaCondition,
  type MediaFeature,
  type MediaFeatureComparison,
  type MediaInParens,
  type MediaQuery,
} from '@csstools/media-query-list-parser';

/** Length unit used for serialized CSS `sizes` expressions. */
export type SizeUnit = 'px' | 'rem';

/** Shared options for parsing and evaluating HTML `sizes` attributes. */
export interface SizesOptions {
  /**
   * Initial browser font size in px used to resolve `rem` and `em` units.
   * Per WHATWG HTML `<source-size-value>` and W3C Media Queries specs, both `rem` and `em`
   * resolve against the browser's initial font size (typically `16px`).
   */
  readonly rootFontSize?: number;
  /** Fallback viewport width in px if a `vw`-dependent size has no upper viewport bound. Defaults to `1920`. */
  readonly maxViewport?: number;
}

export interface DeriveWidthsOptions extends SizesOptions {
  /** Lowest viewport width in px considered when sampling responsive ranges. Defaults to `320`. */
  readonly minViewport?: number;
  /** Device pixel ratios to generate width candidates for. Defaults to `[1, 2]`. */
  readonly densities?: readonly number[];
  /** Minimum multiplicative step between optional intermediate widths. Defaults to `1.25`. */
  readonly minStepRatio?: number;
  /** Maximum multiplicative gap between consecutive widths before inserting geometric steps. Defaults to `1.6`. */
  readonly maxStepRatio?: number;
}

type Interval = readonly [lo: number, hi: number];

type IntervalSetResult = {
  readonly intervals: readonly Interval[];
  readonly exact: boolean;
};

type ParsedSizeSegment = {
  readonly entry: string;
  readonly browserQuery: string | undefined;
  readonly intervals: readonly Interval[];
  readonly evaluate: (viewportWidth: number) => number;
  readonly usesVw: boolean;
  readonly extrema: (lo: number, hi: number) => readonly number[];
};

type ParsedSizesResult = {
  readonly segments: readonly ParsedSizeSegment[];
  readonly unreachableEntries: readonly string[];
};

const ALL_VIEWPORTS: readonly Interval[] = [[0, Infinity]];

const assertPositiveOption = (value: number, name: string): void => {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number (received ${value})`);
  }
};

// Represent open interval boundaries with the adjacent IEEE-754 value.
const nextNumber = (value: number): number => {
  if (value === Infinity) return Infinity;
  if (value === 0) return Number.MIN_VALUE;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, value);
  bits.setBigUint64(0, bits.getBigUint64(0) + (value > 0 ? 1n : -1n));
  return bits.getFloat64(0);
};

const previousNumber = (value: number): number => -nextNumber(-value);

const normalizeIntervals = (intervals: readonly Interval[]): readonly Interval[] =>
  intervals
    .filter(([lo, hi]) => lo <= hi)
    .toSorted(([aLo], [bLo]) => aLo - bLo)
    .reduce<readonly Interval[]>((acc, [lo, hi]) => {
      const prev = acc.at(-1);
      if (!prev || lo > nextNumber(prev[1])) return [...acc, [lo, hi]];
      return [...acc.slice(0, -1), [prev[0], Math.max(prev[1], hi)]];
    }, []);

const intersectIntervalSets = (
  a: readonly Interval[],
  b: readonly Interval[],
): readonly Interval[] =>
  normalizeIntervals(
    a.flatMap(([aLo, aHi]) =>
      b.flatMap(([bLo, bHi]): readonly Interval[] => {
        const lo = Math.max(aLo, bLo);
        const hi = Math.min(aHi, bHi);
        return lo <= hi ? [[lo, hi]] : [];
      }),
    ),
  );

const subtractInterval = (
  intervals: readonly Interval[],
  [cLo, cHi]: Interval,
): readonly Interval[] =>
  cLo > cHi
    ? intervals
    : intervals.flatMap(([rLo, rHi]): readonly Interval[] => {
        if (rHi < cLo || rLo > cHi) return [[rLo, rHi]];
        return [
          ...(rLo < cLo ? ([[rLo, previousNumber(cLo)]] as const) : []),
          ...(rHi > cHi ? ([[nextNumber(cHi), rHi]] as const) : []),
        ];
      });

const subtractIntervalSets = (
  base: readonly Interval[],
  remove: readonly Interval[],
): readonly Interval[] => remove.reduce(subtractInterval, base);

const unionIntervalSets = (a: readonly Interval[], b: readonly Interval[]): readonly Interval[] =>
  normalizeIntervals([...a, ...b]);

const hasVwUnit = (tokens: readonly CSSToken[]): boolean =>
  tokens.some((token) => isTokenDimension(token) && token[4].unit.toLowerCase() === 'vw');

const resolveTokensToPx = (
  tokens: readonly CSSToken[],
  viewportWidth: number,
  rootFontSize: number,
  sourceLabel: string,
): number => {
  const substituted = tokens
    .map((token) => {
      if (isTokenDimension(token)) {
        const unit = token[4].unit.toLowerCase();
        if (unit === 'rem' || unit === 'em') return `${token[4].value * rootFontSize}px`;
        if (unit === 'vw') return `${(token[4].value / 100) * viewportWidth}px`;
      }
      return token[1];
    })
    .join('')
    .trim();

  const solved = calc(`calc(${substituted})`, {
    toCanonicalUnits: true,
    onParseError: (error) => {
      throw new Error(`Invalid CSS length "${sourceLabel}": ${error.message}`);
    },
  });

  const meaningful = tokenize({ css: solved }).filter(
    (token) => !isTokenWhiteSpaceOrComment(token) && !isTokenEOF(token),
  );
  const [only] = meaningful;
  if (meaningful.length === 1 && only) {
    if (isTokenDimension(only) && only[4].unit.toLowerCase() === 'px') return only[4].value;
    if (isTokenNumber(only) && only[4].value === 0) return 0;
  }

  throw new Error(`Could not resolve CSS length "${sourceLabel}" to pixels (got "${solved}")`);
};

// Every branch of a piecewise-linear CSS expression is an affine expression. Expanding
// min/max/clamp/abs lets us inspect their intersections without sampling every viewport.
const expandSizeBranches = (nodes: readonly ComponentValue[]): string[] => {
  let expressions = [''];
  for (const node of nodes) {
    let alternatives: string[];
    if (isFunctionNode(node)) {
      const name = node.getName().toLowerCase();
      if (name === 'min' || name === 'max' || name === 'clamp') {
        const args = parseCommaSeparatedListOfComponentValues(node.value.flatMap((part) => part.tokens()));
        alternatives = args.flatMap((arg) => expandSizeBranches(arg));
        alternatives = alternatives.map((expression) => `calc(${expression})`);
      } else if (name === 'abs') {
        alternatives = expandSizeBranches(node.value).flatMap((expression) => [
          `calc(${expression})`,
          `calc(-1 * (${expression}))`,
        ]);
      } else {
        alternatives = expandSizeBranches(node.value).map((expression) => `${node.getName()}(${expression})`);
      }
    } else if (isSimpleBlockNode(node)) {
      alternatives = expandSizeBranches(node.value).map((expression) => `(${expression})`);
    } else {
      alternatives = [node.toString()];
    }
    expressions = expressions.flatMap((prefix) => alternatives.map((suffix) => prefix + suffix));
  }
  return expressions;
};

type Linearity = { readonly supported: boolean; readonly dependsOnViewport: boolean };

/** Check the expression structure, including products and divisors, before deriving extrema. */
const analyzeLinearity = (nodes: readonly ComponentValue[]): Linearity => {
  let sumDepends = false;
  let productDepends = false;
  let operator: string | undefined;
  let hasOperand = false;

  for (const node of nodes) {
    if (isWhiteSpaceOrCommentNode(node)) continue;
    const text = node.toString();
    if (isTokenNode(node) && ['+', '-', '*', '/'].includes(text)) {
      if (!hasOperand || operator) return { supported: false, dependsOnViewport: true };
      operator = text;
      continue;
    }

    let value: Linearity;
    if (isFunctionNode(node)) {
      const name = node.getName().toLowerCase();
      const dependsOnViewport = hasVwUnit(node.tokens());
      if (!dependsOnViewport) {
        value = { supported: true, dependsOnViewport: false };
      } else if (name === 'calc' || name === 'abs') {
        value = analyzeLinearity(node.value);
      } else if (name === 'min' || name === 'max' || name === 'clamp') {
        const args = parseCommaSeparatedListOfComponentValues(node.value.flatMap((part) => part.tokens()));
        const analyses = args.map(analyzeLinearity);
        value = {
          supported: analyses.every((analysis) => analysis.supported),
          dependsOnViewport: analyses.some((analysis) => analysis.dependsOnViewport),
        };
      } else {
        value = { supported: false, dependsOnViewport: true };
      }
    } else if (isSimpleBlockNode(node)) {
      value = analyzeLinearity(node.value);
    } else {
      value = { supported: true, dependsOnViewport: hasVwUnit(node.tokens()) };
    }

    if (!value.supported || (hasOperand && !operator)) {
      return { supported: false, dependsOnViewport: true };
    }
    if (operator === '+' || operator === '-') {
      sumDepends ||= productDepends;
      productDepends = value.dependsOnViewport;
    } else if (operator === '*') {
      if (productDepends && value.dependsOnViewport) {
        return { supported: false, dependsOnViewport: true };
      }
      productDepends ||= value.dependsOnViewport;
    } else if (operator === '/') {
      if (value.dependsOnViewport) return { supported: false, dependsOnViewport: true };
    } else {
      productDepends = value.dependsOnViewport;
    }
    hasOperand = true;
    operator = undefined;
  }

  return { supported: hasOperand && !operator, dependsOnViewport: sumDepends || productDepends };
};

const sizeExtrema = (
  valueNode: ComponentValue,
  rootFontSize: number,
  evaluate: (viewport: number) => number,
): ((lo: number, hi: number) => readonly number[]) => {
  let branches: { intercept: number; slope: number }[] | undefined;

  return (lo, hi) => {
    if (!analyzeLinearity([valueNode]).supported) {
      throw new Error(`Cannot reliably derive widths from viewport-dependent CSS expression "${valueNode.toString().trim()}"`);
    }
    branches ??= expandSizeBranches([valueNode]).map((expression) => {
      const tokens = tokenize({ css: expression });
      const valueAt = (viewport: number) => resolveTokensToPx(tokens, viewport, rootFontSize, expression);
      const intercept = valueAt(0);
      const slope = (valueAt(1000) - intercept) / 1000;
      return { intercept, slope };
    });
    let min = Math.min(evaluate(lo), evaluate(hi));
    let max = Math.max(evaluate(lo), evaluate(hi));
    const consider = (viewport: number): void => {
      const width = evaluate(viewport);
      min = Math.min(min, width);
      max = Math.max(max, width);
    };
    const lines = [...branches, { intercept: 0, slope: 0 }];
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const first = lines[i]!;
        const second = lines[j]!;
        if (first.slope === second.slope) continue;
        const intersection = (second.intercept - first.intercept) / (first.slope - second.slope);
        if (intersection > lo && intersection < hi) consider(intersection);
      }
    }
    return [min, max];
  };
};

const compileSourceSizeValue = (
  valueNode: ComponentValue,
  rootFontSize: number,
  requireReliableExtrema: boolean,
): Pick<ParsedSizeSegment, 'usesVw' | 'evaluate' | 'extrema'> => {
  const sourceLabel = valueNode.toString().trim();
  if (requireReliableExtrema && !analyzeLinearity([valueNode]).supported) {
    throw new Error(`Cannot reliably derive widths from viewport-dependent CSS expression "${sourceLabel}"`);
  }
  const valueTokens = valueNode.tokens();
  const usesVw = hasVwUnit(valueTokens);
  const isMathFunction = isFunctionNode(valueNode);

  // Eagerly validate syntax and units even if this sizes branch never matches a sampled viewport.
  const probeAtZero = resolveTokensToPx(valueTokens, 0, rootFontSize, sourceLabel);
  const probeAtHundred = usesVw
    ? resolveTokensToPx(valueTokens, 100, rootFontSize, sourceLabel)
    : probeAtZero;

  if (!isMathFunction && (probeAtZero < 0 || probeAtHundred < 0)) {
    throw new Error(`Negative CSS length "${sourceLabel}" is not valid in sizes`);
  }

  const evaluate = (vw: number): number =>
    Math.max(0, resolveTokensToPx(valueTokens, vw, rootFontSize, sourceLabel));
  return { usesVw, evaluate, extrema: sizeExtrema(valueNode, rootFontSize, evaluate) };
};

const comparisonToIntervals = (op: MediaFeatureComparison, px: number): readonly Interval[] => {
  switch (op) {
    case MediaFeatureGT.GT_OR_EQ:
      return normalizeIntervals([[Math.max(0, px), Infinity]]);
    case MediaFeatureGT.GT:
      return normalizeIntervals([[Math.max(0, nextNumber(px)), Infinity]]);
    case MediaFeatureLT.LT_OR_EQ:
      return normalizeIntervals([[0, px]]);
    case MediaFeatureLT.LT:
      return normalizeIntervals([[0, previousNumber(px)]]);
    case MediaFeatureEQ.EQ:
      return normalizeIntervals([[px, px]]).filter(([lo]) => lo >= 0);
  }
};

const comparisonToRelativeIntervals = (
  op: MediaFeatureComparison,
  tokens: readonly CSSToken[],
  rootFontSize: number,
  label: string,
): readonly Interval[] => {
  if (!hasVwUnit(tokens)) {
    return comparisonToIntervals(op, resolveTokensToPx(tokens, 0, rootFontSize, label));
  }

  const nodes = parseCommaSeparatedListOfComponentValues([...tokens]).flat();
  if (!analyzeLinearity(nodes).supported) {
    throw new Error(`Non-linear viewport-dependent media condition is not supported: "${label}"`);
  }
  const lines = expandSizeBranches(nodes).map((branch) => {
    const branchTokens = tokenize({ css: branch });
    const at = (viewport: number) => resolveTokensToPx(branchTokens, viewport, rootFontSize, branch);
    const intercept = at(0);
    const slope = (at(1000) - intercept) / 1000;
    return { intercept, slope };
  });
  lines.push({ intercept: 0, slope: 1 });

  const points = new Set([0]);
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const left = lines[i]!;
      const right = lines[j]!;
      if (left.slope === right.slope) continue;
      const intersection = (right.intercept - left.intercept) / (left.slope - right.slope);
      if (!Number.isFinite(intersection) || intersection < 0) continue;
      points.add(intersection);
    }
  }

  const boundaries = [...points].sort((a, b) => a - b);
  const matches = (viewport: number): boolean => {
    const width = resolveTokensToPx(tokens, viewport, rootFontSize, label);
    switch (op) {
      case MediaFeatureGT.GT_OR_EQ: return viewport >= width;
      case MediaFeatureGT.GT: return viewport > width;
      case MediaFeatureLT.LT_OR_EQ: return viewport <= width;
      case MediaFeatureLT.LT: return viewport < width;
      case MediaFeatureEQ.EQ: return viewport === width;
    }
  };
  return normalizeIntervals(boundaries.flatMap((boundary, index): readonly Interval[] => {
    const next = boundaries[index + 1];
    const lo = nextNumber(boundary);
    const hi = next === undefined ? Infinity : previousNumber(next);
    const sample = next === undefined ? Math.max(lo, boundary + Math.max(1, Math.abs(boundary))) : lo + (hi - lo) / 2;
    return [
      ...(matches(boundary) ? ([[boundary, boundary]] as const) : []),
      ...(lo <= hi && matches(sample) ? ([[lo, hi]] as const) : []),
    ];
  }));
};

const RANGE_MEDIA_FEATURES = new Set([
  'width',
  'height',
  'aspect-ratio',
  'resolution',
  'color',
  'color-index',
  'monochrome',
  'device-width',
  'device-height',
  'device-aspect-ratio',
  'horizontal-viewport-segments',
  'vertical-viewport-segments',
  '-webkit-device-pixel-ratio',
]);

const DISCRETE_MEDIA_FEATURES = new Set([
  'orientation',
  'scan',
  'grid',
  'update',
  'overflow-block',
  'overflow-inline',
  'color-gamut',
  'display-mode',
  'dynamic-range',
  'video-dynamic-range',
  'pointer',
  'hover',
  'any-pointer',
  'any-hover',
  'prefers-reduced-motion',
  'prefers-reduced-transparency',
  'prefers-contrast',
  'forced-colors',
  'prefers-color-scheme',
  'prefers-reduced-data',
  'scripting',
  'inverted-colors',
  'nav-controls',
  'environment-blending',
]);

const isKnownPlainMediaFeature = (name: string): boolean => {
  if (RANGE_MEDIA_FEATURES.has(name) || DISCRETE_MEDIA_FEATURES.has(name)) return true;
  if (name.startsWith('min-') || name.startsWith('max-')) {
    return RANGE_MEDIA_FEATURES.has(name.slice(4));
  }
  if (name.startsWith('-webkit-min-') || name.startsWith('-webkit-max-')) {
    return RANGE_MEDIA_FEATURES.has(`-webkit-${name.slice(12)}`);
  }
  return false;
};

const evaluateMediaFeature = (
  mediaFeature: MediaFeature,
  rootFontSize: number,
): IntervalSetResult => {
  const { feature } = mediaFeature;
  const featureName = feature.getName().toLowerCase();

  if (isMediaFeatureBoolean(feature)) {
    if (!RANGE_MEDIA_FEATURES.has(featureName) && !DISCRETE_MEDIA_FEATURES.has(featureName)) {
      throw new Error(`Invalid or unknown media feature in sizes attribute: "(${feature.toString()})"`);
    }
    if (featureName === 'width') {
      return { intervals: [[Number.MIN_VALUE, Infinity]], exact: true };
    }
    return { intervals: ALL_VIEWPORTS, exact: false };
  }

  if (isMediaFeaturePlain(feature)) {
    if (!isKnownPlainMediaFeature(featureName)) {
      throw new Error(`Invalid or unknown media feature in sizes attribute: "(${feature.toString()})"`);
    }
    if (featureName !== 'min-width' && featureName !== 'max-width' && featureName !== 'width') {
      return { intervals: ALL_VIEWPORTS, exact: false };
    }
    const op =
      featureName === 'min-width'
        ? MediaFeatureGT.GT_OR_EQ
        : featureName === 'max-width'
          ? MediaFeatureLT.LT_OR_EQ
          : MediaFeatureEQ.EQ;
    return { intervals: comparisonToRelativeIntervals(op, feature.value.tokens(), rootFontSize, feature.toString()), exact: true };
  }

  if (!RANGE_MEDIA_FEATURES.has(featureName)) {
    throw new Error(`Invalid or unknown media feature in sizes attribute: "(${feature.toString()})"`);
  }

  if (featureName !== 'width') {
    return { intervals: ALL_VIEWPORTS, exact: false };
  }

  if (isMediaFeatureRangeNameValue(feature)) {
    const op = feature.operatorKind();
    if (!op) throw new Error(`Invalid media feature comparison: "${feature.toString()}"`);
    return { intervals: comparisonToRelativeIntervals(op, feature.value.tokens(), rootFontSize, feature.toString()), exact: true };
  }

  if (isMediaFeatureRangeValueName(feature)) {
    const rawOp = feature.operatorKind();
    const op = rawOp ? invertComparison(rawOp) : false;
    if (!op) throw new Error(`Invalid media feature comparison: "${feature.toString()}"`);
    return { intervals: comparisonToRelativeIntervals(op, feature.value.tokens(), rootFontSize, feature.toString()), exact: true };
  }

  if (isMediaFeatureRangeValueNameValue(feature)) {
    const rawLeftOp = feature.valueOneOperatorKind();
    const leftOp = rawLeftOp ? invertComparison(rawLeftOp) : false;
    const rightOp = feature.valueTwoOperatorKind();
    if (!leftOp || !rightOp) {
      throw new Error(`Invalid media feature range: "${feature.toString()}"`);
    }
    return {
      intervals: intersectIntervalSets(
        comparisonToRelativeIntervals(leftOp, feature.valueOne.tokens(), rootFontSize, feature.toString()),
        comparisonToRelativeIntervals(rightOp, feature.valueTwo.tokens(), rootFontSize, feature.toString()),
      ),
      exact: true,
    };
  }

  return { intervals: ALL_VIEWPORTS, exact: false };
};

const evaluateMediaInParens = (
  node: MediaInParens,
  rootFontSize: number,
): IntervalSetResult => {
  if (isMediaFeature(node.media)) return evaluateMediaFeature(node.media, rootFontSize);
  if (isMediaCondition(node.media)) return evaluateMediaCondition(node.media, rootFontSize);
  throw new Error(`Invalid or unsupported media condition in sizes attribute: "${node.toString()}"`);
};

const evaluateMediaCondition = (
  condition: MediaCondition,
  rootFontSize: number,
): IntervalSetResult => {
  const { media } = condition;

  if (isMediaInParens(media)) {
    return evaluateMediaInParens(media, rootFontSize);
  }

  if (isMediaNot(media)) {
    const inner = evaluateMediaInParens(media.media, rootFontSize);
    return inner.exact
      ? { intervals: subtractIntervalSets(ALL_VIEWPORTS, inner.intervals), exact: true }
      : { intervals: ALL_VIEWPORTS, exact: false };
  }

  if (isMediaConditionListWithAnd(media)) {
    const parts = [media.leading, ...media.list.map((item) => item.media)].map((part) =>
      evaluateMediaInParens(part, rootFontSize),
    );
    return parts.reduce<IntervalSetResult>(
      (acc, part) => ({
        intervals: intersectIntervalSets(acc.intervals, part.intervals),
        exact: acc.exact && part.exact,
      }),
      { intervals: ALL_VIEWPORTS, exact: true },
    );
  }

  if (isMediaConditionListWithOr(media)) {
    const parts = [media.leading, ...media.list.map((item) => item.media)].map((part) =>
      evaluateMediaInParens(part, rootFontSize),
    );
    return parts.reduce<IntervalSetResult>(
      (acc, part) => ({
        intervals: unionIntervalSets(acc.intervals, part.intervals),
        exact: acc.exact && part.exact,
      }),
      { intervals: [], exact: true },
    );
  }

  return { intervals: ALL_VIEWPORTS, exact: false };
};

const evaluateMediaQuery = (query: MediaQuery, rootFontSize: number): IntervalSetResult => {
  if (isMediaQueryInvalid(query)) {
    throw new Error(`Invalid media condition in sizes attribute: "${query.toString()}"`);
  }

  if (isMediaQueryWithType(query)) {
    throw new Error(
      `Media types are not valid in sizes attributes ("${query.toString().trim()}"); use a media condition without "${query.getMediaType()}"`,
    );
  }

  return evaluateMediaCondition(query.media, rootFontSize);
};

const parseMediaConditionBounds = (
  mediaTokens: CSSToken[],
  rootFontSize: number,
): IntervalSetResult => {
  if (mediaTokens.length === 0) {
    return { intervals: ALL_VIEWPORTS, exact: true };
  }

  const queries = parseFromTokens(mediaTokens);
  const [query] = queries;
  if (queries.length !== 1 || !query) {
    throw new Error('Expected a single media condition per sizes entry');
  }
  return evaluateMediaQuery(query, rootFontSize);
};

const splitEntryNodes = (
  entry: readonly ComponentValue[],
):
  | { readonly entry: string; readonly mediaTokens: CSSToken[]; readonly valueNode: ComponentValue }
  | undefined => {
  const valueIndex = entry.findLastIndex((node) => !isWhiteSpaceOrCommentNode(node));
  if (valueIndex === -1) return undefined;
  const valueNode = entry[valueIndex];
  if (!valueNode) return undefined;
  const entryText = entry
    .map((node) => node.toString())
    .join('')
    .trim();
  if (isSimpleBlockNode(valueNode)) {
    throw new Error(`Missing length value in sizes entry "${entryText}"`);
  }
  const mediaNodes = entry.slice(0, valueIndex);
  const hasMediaCondition = mediaNodes.some((node) => !isWhiteSpaceOrCommentNode(node));
  return {
    entry: entryText,
    mediaTokens: hasMediaCondition ? mediaNodes.flatMap((node) => node.tokens()) : [],
    valueNode,
  };
};

const parseSizes = (sizes: string, rootFontSize: number, requireReliableExtrema = false): ParsedSizesResult => {
  assertPositiveOption(rootFontSize, 'rootFontSize');
  const entries = parseCommaSeparatedListOfComponentValues(tokenize({ css: sizes }))
    .map(splitEntryNodes)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);

  if (entries.length === 0) {
    throw new Error('sizes attribute must not be empty');
  }

  const { remaining, segments, unreachableEntries } = entries.reduce<{
    readonly remaining: readonly Interval[];
    readonly segments: readonly ParsedSizeSegment[];
    readonly unreachableEntries: readonly string[];
  }>(
    (state, { entry, mediaTokens, valueNode }) => {
      const { intervals, exact } = parseMediaConditionBounds(mediaTokens, rootFontSize);
      const { usesVw, evaluate, extrema } = compileSourceSizeValue(valueNode, rootFontSize, requireReliableExtrema);
      const matched = intersectIntervalSets(state.remaining, intervals);

      if (matched.length === 0) {
        return {
          remaining: state.remaining,
          segments: state.segments,
          unreachableEntries: [...state.unreachableEntries, entry],
        };
      }

      // Preserve the configured initial font size in mixed queries such as width + orientation.
      const browserQuery = exact ? undefined : mediaTokens.map((token) => {
        if (isTokenDimension(token) && ['rem', 'em'].includes(token[4].unit.toLowerCase())) {
          return `${token[4].value * rootFontSize}px`;
        }
        return token[1];
      }).join('').trim();
      return {
        remaining: exact ? subtractIntervalSets(state.remaining, intervals) : state.remaining,
        segments: [...state.segments, { entry, intervals: matched, evaluate, extrema, usesVw, browserQuery }],
        unreachableEntries: state.unreachableEntries,
      };
    },
    { remaining: ALL_VIEWPORTS, segments: [], unreachableEntries: [] },
  );

  // Per WHATWG HTML, unmatched viewports fall back to the default source size of 100vw.
  const allSegments: readonly ParsedSizeSegment[] =
    remaining.length > 0
      ? [
          ...segments,
          {
            entry: '100vw',
            browserQuery: undefined,
            intervals: remaining,
            evaluate: (vw: number) => vw,
            extrema: (lo: number, hi: number) => [lo, hi],
            usesVw: true,
          },
        ]
      : segments;

  return { segments: allSegments, unreachableEntries };
};

const assertAllEntriesReachable = (
  sizes: string,
  unreachableEntries: readonly string[],
): void => {
  if (unreachableEntries.length > 0) {
    throw new Error(
      `Unreachable sizes ${unreachableEntries.length === 1 ? 'entry' : 'entries'} (${unreachableEntries.map((entry) => `"${entry}"`).join(', ')}) in "${sizes}"`,
    );
  }
};

/**
 * Returns any entries in an HTML `sizes` attribute that can never match because earlier entries
 * already cover their viewport range (or because their media condition is unsatisfiable).
 *
 * @param sizes - The HTML `sizes` attribute string.
 * @param options - Optional initial browser font size (`rootFontSize`, default `16`).
 */
export const findUnreachableSizeEntries = (
  sizes: string,
  { rootFontSize = 16 }: Pick<SizesOptions, 'rootFontSize'> = {},
): readonly string[] => parseSizes(sizes, rootFontSize).unreachableEntries;

/**
 * Evaluates the predicted rendered CSS pixel width of an HTML `sizes` attribute at a specific
 * viewport width. The first potentially matching entry is used when a condition
 * also depends on browser state such as orientation.
 *
 * @param sizes - The HTML `sizes` attribute string.
 * @param viewportWidth - The viewport width in CSS pixels.
 * @param options - Optional initial browser font size (`rootFontSize`, default `16`).
 */
export const evaluateSizesAtViewport = (
  sizes: string,
  viewportWidth: number,
  { rootFontSize = 16 }: Pick<SizesOptions, 'rootFontSize'> = {},
): number => {
  if (!Number.isFinite(viewportWidth) || viewportWidth < 0) {
    throw new Error(`viewportWidth must be a non-negative finite number (received ${viewportWidth})`);
  }
  return evaluateParsedSizes(parseSizes(sizes, rootFontSize).segments, sizes, viewportWidth);
};

const evaluateParsedSizes = (
  segments: readonly ParsedSizeSegment[],
  sizes: string,
  viewportWidth: number,
  matchingQueries?: ReadonlySet<string>,
): number => {
  const matched = segments.find(({ intervals, browserQuery }) =>
    intervals.some(([lo, hi]) => viewportWidth >= lo && viewportWidth <= hi) &&
    (!browserQuery || !matchingQueries || matchingQueries.has(browserQuery)),
  );
  if (!matched) {
    // HTML's default source size when none of the media conditions match is 100vw.
    if (matchingQueries) return viewportWidth;
    throw new Error(`No sizes entry matched viewport width ${viewportWidth}px in "${sizes}"`);
  }
  return matched.evaluate(viewportWidth);
};

/**
 * Extracts all finite positive viewport boundary widths (`bp - 1` and `bp`) from an HTML `sizes`
 * attribute, useful for testing both sides of every breakpoint transition.
 *
 * @param sizes - The HTML `sizes` attribute string.
 * @param options - Optional initial browser font size (`rootFontSize`, default `16`).
 */
export const deriveViewportBoundariesFromSizes = (
  sizes: string,
  { rootFontSize = 16 }: Pick<SizesOptions, 'rootFontSize'> = {},
): number[] => viewportBoundaries(parseSizes(sizes, rootFontSize).segments);

const viewportBoundaries = (segments: readonly ParsedSizeSegment[]): number[] => [
  ...new Set(
    segments.flatMap(({ intervals }) =>
      intervals.flatMap(([lo, hi]) =>
        [lo, hi].filter((width) => Number.isFinite(width) && width > 0)
          .flatMap((width) => [Math.floor(width), Math.ceil(width)].filter((value) => value > 0)),
      ),
    ),
  ),
].toSorted((a, b) => a - b);

/** Compile an existing sizes attribute once for the browser's measurement sweep. */
export const prepareSizesAudit = (sizes: string, rootFontSize: number) => {
  const { segments, unreachableEntries } = parseSizes(sizes, rootFontSize);
  return {
    unreachableEntries,
    boundaries: viewportBoundaries(segments),
    queries: segments.flatMap(({ browserQuery }) => browserQuery ? [browserQuery] : []),
    evaluate: (viewport: number, matchingQueries: ReadonlySet<string>) =>
      evaluateParsedSizes(segments, sizes, viewport, matchingQueries),
  };
};

/**
 * Derives the maximum rendered 1x CSS pixel width from an HTML `sizes` attribute string.
 * Throws if any entry is unreachable or a viewport-dependent expression cannot be analyzed reliably.
 *
 * @param sizes - The HTML `sizes` attribute string.
 * @param options - Optional initial font size (default `16`) and fallback max viewport width (default `1920`).
 */
export const deriveMaxWidthFromSizes = (
  sizes: string,
  { rootFontSize = 16, maxViewport = 1920 }: SizesOptions = {},
): number => {
  assertPositiveOption(maxViewport, 'maxViewport');
  const { segments, unreachableEntries } = parseSizes(sizes, rootFontSize, true);
  assertAllEntriesReachable(sizes, unreachableEntries);

  const maxWidth = segments.reduce(
    (best, { intervals, extrema, usesVw }) =>
      intervals.reduce((segmentBest, [mLo, mHi]) => {
        const upper = mHi === Infinity ? (usesVw ? Math.max(mLo, maxViewport) : mLo) : mHi;
        const candidate = Math.max(...extrema(mLo, upper));
        return Math.max(segmentBest, candidate);
      }, best),
    0,
  );

  const result = Math.ceil(maxWidth);
  if (!Number.isFinite(result) || result <= 0) {
    throw new Error(`Could not derive a positive max width from sizes: "${sizes}"`);
  }
  return result;
};

const fillWidthGap = (prev: number, next: number, maxStepRatio: number): readonly number[] => {
  const ratio = next / prev;
  if (ratio <= maxStepRatio) return [next];
  const steps = Math.ceil(Math.log(ratio) / Math.log(maxStepRatio));
  const intermediates = Array.from({ length: steps - 1 }, (_, index) =>
    Math.ceil(prev * ratio ** ((index + 1) / steps)),
  );
  return [...intermediates, next];
};

/**
 * Derives a compact, sorted `widths` array for responsive `srcset` generation directly from an
 * HTML `sizes` attribute string. Throws if an entry is unreachable or a viewport-dependent expression
 * cannot be analyzed reliably.
 *
 * @param sizes - The HTML `sizes` attribute string.
 * @param options - Optional viewport range, DPR densities, and step ratio thresholds.
 */
export const deriveWidthsFromSizes = (
  sizes: string,
  {
    rootFontSize = 16,
    minViewport = 320,
    maxViewport = 1920,
    densities = [1, 2],
    minStepRatio = 1.25,
    maxStepRatio = 1.6,
  }: DeriveWidthsOptions = {},
): number[] => {
  assertPositiveOption(minViewport, 'minViewport');
  assertPositiveOption(maxViewport, 'maxViewport');
  if (minViewport > maxViewport) {
    throw new Error(`minViewport (${minViewport}) must not exceed maxViewport (${maxViewport})`);
  }
  if (!Number.isFinite(minStepRatio) || minStepRatio <= 1) {
    throw new Error(`minStepRatio must be greater than 1 (received ${minStepRatio})`);
  }
  if (!Number.isFinite(maxStepRatio) || maxStepRatio <= 1) {
    throw new Error(`maxStepRatio must be greater than 1 (received ${maxStepRatio})`);
  }
  if (densities.length === 0 || densities.some((d) => !Number.isFinite(d) || d <= 0)) {
    throw new Error('densities must contain at least one positive finite number');
  }
  const { segments, unreachableEntries } = parseSizes(sizes, rootFontSize, true);
  assertAllEntriesReachable(sizes, unreachableEntries);

  const viewportBounds: readonly Interval[] = [[minViewport, maxViewport]];
  const ranges = segments.flatMap(({ intervals, extrema }) =>
    intersectIntervalSets(intervals, viewportBounds).flatMap(([lo, hi]) => {
      const values = extrema(lo, hi);
      return densities.flatMap((density) => {
        const min = Math.max(1, Math.ceil(Math.min(...values) * density));
        const max = Math.ceil(Math.max(...values) * density);
        return max > 0 ? [{ min, max }] : [];
      });
    }),
  );

  if (ranges.length === 0) {
    throw new Error(`Could not derive responsive widths from sizes: "${sizes}"`);
  }

  // Fixed sizes must retain the exact candidates for every selected density.
  const fixedWidths = new Set(ranges.filter(({ min, max }) => min === max).map(({ min }) => min));
  const candidates = [...new Set(ranges.flatMap(({ min, max }) =>
    min === max ? [min] : [min, ...fillWidthGap(min, max, maxStepRatio)],
  ))].toSorted((a, b) => a - b);
  const coalesced = candidates.reduceRight<readonly number[]>((kept, width) => {
    const next = kept[0];
    return fixedWidths.has(width) || next === undefined || next / width >= minStepRatio
      ? [width, ...kept] : kept;
  }, []);
  // Coalescing can widen a gap; fill it only inside an actual variable range.
  const filled = ranges.flatMap(({ min, max }) => {
    if (min === max) return [];
    const inRange = coalesced.filter((width) => width >= min && width < max);
    const upper = coalesced.find((width) => width >= max) ?? max;
    const anchors = [min, ...inRange.filter((width) => width > min), upper];
    return anchors.flatMap((width, index) => index === 0 ? [] : fillWidthGap(anchors[index - 1]!, width, maxStepRatio))
      .filter((width) => width <= max);
  });
  return [...new Set([...coalesced, ...filled])].toSorted((a, b) => a - b);
};
