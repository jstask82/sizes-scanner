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

  it('derives max widths and viewport boundaries', () => {
    expect(deriveMaxWidthFromSizes(HERO_SIZES)).toBe(991);
    expect(deriveMaxWidthFromSizes(GRID_SIZES)).toBe(599);
    expect(deriveViewportBoundariesFromSizes(HERO_SIZES)).toEqual([1023, 1024, 1244, 1245]);
    expect(deriveViewportBoundariesFromSizes(GRID_SIZES)).toEqual([
      639, 640, 767, 768, 1023, 1024, 1343, 1344,
    ]);
  });

  it('derives sorted responsive srcset widths', () => {
    expect(deriveWidthsFromSizes(HERO_SIZES)).toEqual([288, 408, 576, 804, 1120, 1490, 1982]);
    expect(deriveWidthsFromSizes(GRID_SIZES)).toEqual([216, 336, 432, 672, 898, 1198]);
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
});
