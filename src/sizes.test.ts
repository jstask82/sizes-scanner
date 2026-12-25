import { describe, expect, it } from 'vitest';
import {
  deriveMaxWidthFromSizes,
  deriveViewportBoundariesFromSizes,
  deriveWidthsFromSizes,
  evaluateSizesAtViewport,
  findUnreachableSizeEntries,
} from './sizes.js';

const HERO_SIZES = '(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)';
const GRID_SIZES =
  '(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 40px), (min-width: 768px) calc((100vw - 128px) / 3), (min-width: 640px) calc(50vw - 48px), calc(100vw - 40px)';

describe('sizes parser, evaluator, linter, and width derivation', () => {
  it('evaluates predicted widths at specific viewports', () => {
    expect(evaluateSizesAtViewport(HERO_SIZES, 375)).toBe(343);
    expect(evaluateSizesAtViewport(HERO_SIZES, 1023)).toBe(991);
    expect(evaluateSizesAtViewport(HERO_SIZES, 1024)).toBeCloseTo(460.8, 5);
    expect(evaluateSizesAtViewport(HERO_SIZES, 1245)).toBe(560);
    expect(evaluateSizesAtViewport(GRID_SIZES, 768)).toBeCloseTo(213.3333, 3);
  });

  it('resolves viewport-relative media query thresholds', () => {
    const sizes = '(min-width: calc(50vw + 400px)) 200px, 100px';
    expect(evaluateSizesAtViewport(sizes, 500)).toBe(100);
    expect(evaluateSizesAtViewport(sizes, 799)).toBe(100);
    expect(evaluateSizesAtViewport(sizes, 800)).toBe(200);
    expect(deriveViewportBoundariesFromSizes(sizes)).toEqual([799, 800]);
    expect(deriveWidthsFromSizes(sizes)).toEqual([100, 200, 400]);
    const max = '(max-width: calc(150vw - 400px)) 200px, 100px';
    expect(evaluateSizesAtViewport(max, 799)).toBe(100);
    expect(evaluateSizesAtViewport(max, 800)).toBe(200);
    const strict = '(width > calc(50vw + 400px)) 200px, 100px';
    expect(evaluateSizesAtViewport(strict, 800)).toBe(100);
    expect(evaluateSizesAtViewport(strict, 801)).toBe(200);
    const nested = '(min-width: max(400px, 50vw)) 200px, 100px';
    expect(evaluateSizesAtViewport(nested, 399)).toBe(100);
    expect(evaluateSizesAtViewport(nested, 400)).toBe(200);
    const fractional = '(min-width: calc(50vw + 400.25px)) 200px, 100px';
    expect(evaluateSizesAtViewport(fractional, 800.49)).toBe(100);
    expect(evaluateSizesAtViewport(fractional, 800.5)).toBe(200);
    expect(deriveViewportBoundariesFromSizes(fractional)).toEqual([800, 801]);
    const absolute = '(min-width: abs(100vw - 600px)) 200px, 100px';
    expect(evaluateSizesAtViewport(absolute, 299)).toBe(100);
    expect(evaluateSizesAtViewport(absolute, 300)).toBe(200);
  });

  it('derives max widths and viewport boundaries', () => {
    expect(deriveMaxWidthFromSizes(HERO_SIZES)).toBe(992);
    expect(deriveMaxWidthFromSizes(GRID_SIZES)).toBe(600);
    expect(deriveViewportBoundariesFromSizes(HERO_SIZES)).toEqual([1023, 1024, 1244, 1245]);
    expect(deriveViewportBoundariesFromSizes(GRID_SIZES)).toEqual([
      639, 640, 767, 768, 1023, 1024, 1343, 1344,
    ]);
  });

  it('respects fractional viewports and sizes immediately beside media boundaries', () => {
    const sizes = '(min-width: 800px) 100px, calc(500px - 10 * abs(100vw - 799.5px))';
    expect(evaluateSizesAtViewport(sizes, 799.5)).toBe(500);
    expect(evaluateSizesAtViewport(sizes, 800)).toBe(100);
    expect(deriveMaxWidthFromSizes(sizes)).toBe(500);
    expect(deriveWidthsFromSizes(sizes).at(-1)).toBe(1000);

    const fractional = '(width: 800.5px) 900px, 100px';
    expect(evaluateSizesAtViewport(fractional, 800)).toBe(100);
    expect(evaluateSizesAtViewport(fractional, 800.5)).toBe(900);
    expect(findUnreachableSizeEntries(fractional)).toEqual([]);
    expect(deriveMaxWidthFromSizes(fractional)).toBe(900);
    expect(deriveMaxWidthFromSizes('(min-width: 800.5px) 100px, 100vw')).toBe(801);
  });

  it('includes extrema inside nested CSS math expressions', () => {
    const sizes = 'min(100vw, calc(1200px - 50vw))';
    expect(deriveMaxWidthFromSizes(sizes)).toBe(800);
    expect(deriveWidthsFromSizes(sizes).at(-1)).toBe(1600);
    expect(deriveMaxWidthFromSizes('max(20px, min(100vw, calc(1200px - 50vw)))')).toBe(800);
    expect(deriveMaxWidthFromSizes('min(100vw, calc(1201px - 50vw))')).toBe(801);
    expect(deriveMaxWidthFromSizes('clamp(100px, min(100vw, calc(1200px - 50vw)), 700px)')).toBe(700);
  });

  it('derives fractional extrema from nested abs expressions', () => {
    const sizes = 'calc(500px - 10 * abs(100vw - 800.5px))';
    expect(evaluateSizesAtViewport(sizes, 800)).toBe(495);
    expect(evaluateSizesAtViewport(sizes, 800.5)).toBe(500);
    expect(deriveMaxWidthFromSizes(sizes)).toBe(500);
    expect(deriveWidthsFromSizes(sizes, { minViewport: 799, maxViewport: 802 }).at(-1)).toBe(1000);

    const nested = 'calc(500px - abs(abs(100vw - 800.5px) - 40px))';
    expect(deriveMaxWidthFromSizes(nested)).toBe(500);
    expect(deriveWidthsFromSizes(nested).at(-1)).toBe(1000);
    expect(deriveMaxWidthFromSizes('calc(700px - abs(min(100vw, 1000px) - 800.5px))')).toBe(700);
    expect(deriveMaxWidthFromSizes('abs(-42px)')).toBe(42);
  });

  it('rejects viewport-dependent expressions whose extrema cannot be derived reliably', () => {
    const expressions = [
      'round(100vw, 10px)',
      'abs(round(100vw, 10px))',
      'calc(500px + 100px * sin(100vw / 1px))',
      'calc(100vw * (100vw / 1000px))',
      'calc(1000px / (1 + 100vw / 1000px))',
      'calc(100px + 100vw * ((100vw - 250px) / 1px) * ((100vw - 1000px) / 1px) * ((100vw - 2000px) / 1px))',
    ];
    for (const sizes of expressions) {
      const message = `Cannot reliably derive widths from viewport-dependent CSS expression "${sizes}"`;
      expect(() => deriveMaxWidthFromSizes(sizes)).toThrow(message);
      expect(() => deriveWidthsFromSizes(sizes)).toThrow(message);
    }
    expect(evaluateSizesAtViewport('round(100vw, 10px)', 375)).toBe(380);
    expect(deriveMaxWidthFromSizes('calc(100px + 10px * sin(1rad))')).toBe(109);
  });

  it('derives sorted responsive srcset widths', () => {
    expect(deriveWidthsFromSizes(HERO_SIZES)).toEqual([288, 435, 560, 657, 870, 1120, 1314, 1984]);
    expect(deriveWidthsFromSizes(GRID_SIZES)).toEqual([216, 296, 336, 432, 592, 600, 820, 1200]);
  });

  it('keeps selected densities for fixed widths without filling gaps between fixed sizes', () => {
    expect(deriveWidthsFromSizes('28px')).toEqual([28, 56]);
    expect(deriveWidthsFromSizes('28px', { densities: [1, 1.5, 2] })).toEqual([28, 42, 56]);
    expect(deriveWidthsFromSizes('(min-width: 800px) 300px, 100px')).toEqual([100, 200, 300, 600]);
  });

  it('adds intermediate candidates within variable ranges', () => {
    const widths = deriveWidthsFromSizes('100vw', { minViewport: 320, maxViewport: 1920, densities: [1] });
    expect(widths[0]).toBe(320);
    expect(widths.at(-1)).toBe(1920);
    expect(widths.length).toBeGreaterThan(2);
    for (let i = 1; i < widths.length; i++) expect(widths[i]! / widths[i - 1]!).toBeLessThanOrEqual(1.6);
  });

  it('derives positive widths when the range starts at zero', () => {
    const sizes = 'calc(100vw - 320px)';
    const widths = deriveWidthsFromSizes(sizes, { minViewport: 320, maxViewport: 400, densities: [1, 2] });
    expect(widths.every((width) => width > 0)).toBe(true);
    expect(widths.at(-1)).toBe(160);
    expect(() => deriveWidthsFromSizes('0px')).toThrow(/Could not derive responsive widths/);
    const mixed = deriveWidthsFromSizes('(min-width: 700px) 100px, calc(100vw - 320px)');
    expect(mixed.at(-1)).toBe(760);
  });

  it('detects unreachable entries caused by shadowing or unsatisfiable conditions', () => {
    expect(findUnreachableSizeEntries(HERO_SIZES)).toEqual([]);
    expect(
      findUnreachableSizeEntries('(min-width: 640px) 50vw, (min-width: 1024px) 25vw, 100vw'),
    ).toEqual(['(min-width: 1024px) 25vw']);
    expect(
      findUnreachableSizeEntries('(min-width: 1024px) and (max-width: 640px) 50vw, 100vw'),
    ).toEqual(['(min-width: 1024px) and (max-width: 640px) 50vw']);
  });

  it('applies HTML default 100vw fallback when no unconditioned entry covers all viewports', () => {
    expect(evaluateSizesAtViewport('(min-width: 800px) 500px', 799)).toBe(799);
    expect(evaluateSizesAtViewport('(min-width: 800px) 500px', 800)).toBe(500);
    expect(deriveMaxWidthFromSizes('(min-width: 800px) 500px')).toBe(800);
    expect(deriveViewportBoundariesFromSizes('(min-width: 800px) 500px')).toEqual([799, 800]);
    const widths = deriveWidthsFromSizes('(min-width: 800px) 500px');
    expect(widths[0]).toBe(320);
    expect(widths).toContain(500);
    expect(widths).toContain(1000);
    expect(widths.at(-1)).toBe(1600);
    expect(deriveMaxWidthFromSizes('(orientation: landscape) 50vw', { maxViewport: 800 })).toBe(800);
  });

  it('rejects media types such as screen, all, or print in sizes attributes', () => {
    expect(() => evaluateSizesAtViewport('screen and (min-width: 640px) 50vw, 100vw', 800)).toThrow(
      /Media types are not valid in sizes attributes/,
    );
    expect(() => deriveWidthsFromSizes('all and (min-width: 640px) 50vw, 100vw')).toThrow(
      /Media types are not valid in sizes attributes/,
    );
    expect(() => findUnreachableSizeEntries('not print 50vw, 100vw')).toThrow(
      /Media types are not valid in sizes attributes/,
    );
  });

  it('validates unknown conditions, missing lengths, unreached branches, and negative lengths/calc()', () => {
    expect(() => evaluateSizesAtViewport('(nonsense) 50vw, 100vw', 800)).toThrow(
      /Invalid or unknown media feature/,
    );
    expect(() => findUnreachableSizeEntries('(min-widht: 800px) 50vw, 100vw')).toThrow(
      /Invalid or unknown media feature/,
    );
    expect(() => findUnreachableSizeEntries('(width > ) 50vw, 100vw')).toThrow(
      /Invalid or unsupported media condition/,
    );
    expect(() => findUnreachableSizeEntries('(min-width: 800px), 100vw')).toThrow(
      /Missing length value/,
    );
    expect(() => evaluateSizesAtViewport('(min-width: 2500px) 50%, 200px', 320)).toThrow(
      /Could not resolve CSS length/,
    );
    expect(() => evaluateSizesAtViewport('-100px', 800)).toThrow(/Negative CSS length/);
    expect(() => evaluateSizesAtViewport('-50vw', 800)).toThrow(/Negative CSS length/);
    expect(evaluateSizesAtViewport('calc(50vw - 500px)', 320)).toBe(0);
  });

  it('guards programmatic options against invalid step ratios, viewports, densities, and font sizes', () => {
    expect(() => deriveWidthsFromSizes('100vw', { maxStepRatio: 1 })).toThrow(/maxStepRatio/);
    expect(() => deriveWidthsFromSizes('100vw', { minStepRatio: 1 })).toThrow(/minStepRatio/);
    expect(() => deriveWidthsFromSizes('100vw', { minViewport: 1200, maxViewport: 800 })).toThrow(
      /minViewport/,
    );
    expect(() => deriveWidthsFromSizes('100vw', { densities: [] })).toThrow(/densities/);
    expect(() => deriveMaxWidthFromSizes('100vw', { rootFontSize: 0 })).toThrow(/rootFontSize/);
  });
});
