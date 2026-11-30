import { describe, expect, it } from 'vitest';
import {
  findRefinementMidpoints,
  fitSizesFromSamples,
  formatFormula,
  type WidthSample,
} from './fitSizes.js';
import { evaluateSizesAtViewport } from './sizes.js';

const sampleCurve = (
  viewports: readonly number[],
  fn: (vp: number) => number,
): readonly WidthSample[] => viewports.map((viewport) => ({ viewport, width: fn(viewport) }));

describe('formatFormula', () => {
  it('formats constant, vw, calc, and clean grid fractions in px and rem', () => {
    expect(formatFormula({ kind: 'constant', px: 560 }, 'px')).toBe('560px');
    expect(formatFormula({ kind: 'constant', px: 560 }, 'rem')).toBe('35rem');
    expect(formatFormula({ kind: 'vw', vwPercent: 45, offsetPx: 0 }, 'px')).toBe('45vw');
    expect(formatFormula({ kind: 'vw', vwPercent: 100, offsetPx: -40 }, 'px')).toBe(
      'calc(100vw - 40px)',
    );
    expect(formatFormula({ kind: 'vw', vwPercent: 100, offsetPx: -40 }, 'rem')).toBe(
      'calc(100vw - 2.5rem)',
    );
    expect(
      formatFormula({ kind: 'fraction', numerator: 1, denominator: 3, totalOffsetPx: -128 }, 'px'),
    ).toBe('calc((100vw - 128px) / 3)');
    expect(
      formatFormula({ kind: 'fraction', numerator: 1, denominator: 3, totalOffsetPx: -128 }, 'rem'),
    ).toBe('calc((100vw - 8rem) / 3)');
  });
});

describe('findRefinementMidpoints', () => {
  it('returns no midpoints for a single linear segment', () => {
    const samples = sampleCurve([320, 640, 1024, 1920], (v) => v - 32);
    expect(findRefinementMidpoints(samples, 1)).toEqual([]);
  });

  it('proposes midpoints around a breakpoint jump until pinned to 1px', () => {
    const samples = sampleCurve([600, 664, 728], (v) => (v >= 640 ? v / 2 - 48 : v - 40));
    expect(findRefinementMidpoints(samples, 1)).toEqual([632, 696]);
  });
});

describe('fitSizesFromSamples', () => {
  it('recovers exact hero clamp + breakpoint sizes in px and rem', () => {
    const viewports = [320, 640, 1023, 1024, 1100, 1244, 1245, 1440, 1920];
    const heroFn = (v: number): number =>
      v >= 1245 ? 560 : v >= 1024 ? 0.45 * v : v - 32;
    const samples = sampleCurve(viewports, heroFn);

    const pxFit = fitSizesFromSamples(samples, { unit: 'px', tolerance: 1 });
    expect(pxFit.sizes).toBe('(min-width: 1245px) 560px, (min-width: 1024px) 45vw, calc(100vw - 32px)');
    expect(pxFit.maxError).toBeLessThanOrEqual(0.01);

    const remFit = fitSizesFromSamples(samples, { unit: 'rem', tolerance: 1 });
    expect(remFit.sizes).toBe('(min-width: 1245px) 35rem, (min-width: 1024px) 45vw, calc(100vw - 2rem)');
  });

  it('recovers multi-column responsive grid including 3-column 1/3 fraction cleanly', () => {
    const viewports = [
      320, 500, 639, 640, 700, 767, 768, 900, 1023, 1024, 1200, 1343, 1344, 1600, 1920,
    ];
    const gridFn = (v: number): number => {
      if (v >= 1344) return 296;
      if (v >= 1024) return 0.25 * v - 40;
      if (v >= 768) return (v - 128) / 3;
      if (v >= 640) return 0.5 * v - 48;
      return v - 40;
    };
    const samples = sampleCurve(viewports, gridFn);

    const pxFit = fitSizesFromSamples(samples, { unit: 'px', tolerance: 1 });
    expect(pxFit.sizes).toBe(
      '(min-width: 1344px) 296px, (min-width: 1024px) calc(25vw - 40px), (min-width: 768px) calc((100vw - 128px) / 3), (min-width: 640px) calc(50vw - 48px), calc(100vw - 40px)',
    );

    // Every sample matches the synthesized sizes string within 1px
    samples.forEach(({ viewport, width }) => {
      expect(Math.abs(evaluateSizesAtViewport(pxFit.sizes, viewport) - width)).toBeLessThanOrEqual(
        1,
      );
    });
  });

  it('recognizes a constant fixed-width image as a single length', () => {
    const samples = sampleCurve([320, 640, 1024, 1920], () => 240);
    const fit = fitSizesFromSamples(samples);
    expect(fit.sizes).toBe('240px');
    expect(fit.segments).toHaveLength(1);
  });

  it('segments fractional widths under tight tolerances (< 0.25px) without failing at index 0', () => {
    const gridSamples = sampleCurve([320, 640, 960], (v) => (v - 40) / 3);
    const gridFit = fitSizesFromSamples(gridSamples, { tolerance: 0.1 });
    expect(gridFit.sizes).toBe('calc((100vw - 40px) / 3)');
    expect(gridFit.maxError).toBeLessThanOrEqual(0.1);

    const quarterPxSamples = sampleCurve([320, 640, 960], (v) => 0.5 * v + 1.25);
    const quarterFit = fitSizesFromSamples(quarterPxSamples, { tolerance: 0.1 });
    expect(quarterFit.sizes).toBe('calc(50vw + 1.25px)');
    expect(quarterFit.maxError).toBe(0);
  });

  it('fits decreasing linear image widths as a single calc() segment instead of per-sample constants', () => {
    const samples = sampleCurve([800, 850, 900, 950], (v) => 560 - 0.2 * v);
    const fit = fitSizesFromSamples(samples, { tolerance: 1 });
    expect(fit.sizes).toBe('calc(560px - 20vw)');
    expect(fit.segments).toHaveLength(1);
    expect(evaluateSizesAtViewport(fit.sizes, 850)).toBe(390);
  });
});
