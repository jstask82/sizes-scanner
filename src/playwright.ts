import { formatPageIssues } from './report.js';
import { scanPage, type PlaywrightPage, type ScanPageOptions } from './scanner.js';

/** Return shape compatible with Playwright's `expect.extend(...)` matcher API. */
export interface PlaywrightMatcherResult {
  /** Whether the assertion succeeded. */
  pass: boolean;
  /** Lazily evaluated failure/negation message. */
  message: () => string;
  /** Optional matcher name shown in Playwright reports. */
  name?: string;
}

/**
 * Custom Playwright `expect` matchers for auditing responsive image `sizes` attributes.
 *
 * @example
 * ```ts
 * import { test, expect as baseExpect } from '@playwright/test';
 * import { sizesMatchers } from 'sizes-scanner/playwright';
 *
 * const expect = baseExpect.extend(sizesMatchers);
 *
 * test('hero & gallery sizes match rendered layout', async ({ page }) => {
 *   await page.goto('/gallery', { waitUntil: 'networkidle' });
 *   await expect(page).toHaveAccurateImageSizes({ tolerance: 1 });
 * });
 * ```
 */
export const sizesMatchers = {
  /**
   * Asserts that every visible image on the given Playwright `Page` has accurate, reachable `sizes`
   * attributes within `options.tolerance` across viewports. On failure, prints each issue alongside
   * the suggested `sizes` and `widths` values.
   *
   * @param page - An already-loaded Playwright `Page` fixture.
   * @param options - Optional viewport range, tolerance, selector, and formatting settings.
   */
  async toHaveAccurateImageSizes(
    page: PlaywrightPage,
    options: ScanPageOptions = {},
  ): Promise<PlaywrightMatcherResult> {
    const result = await scanPage(page, options);
    const issuesText = formatPageIssues(result);
    const pass = issuesText.length === 0;
    return {
      name: 'toHaveAccurateImageSizes',
      pass,
      message: () =>
        pass
          ? `Expected ${result.url} to have inaccurate image sizes, but all ${result.images.length} image(s) matched.`
          : `Inaccurate image sizes on ${result.url}:\n\n${issuesText}`,
    };
  },
};

export { scanPage, type PlaywrightPage, type ScanPageOptions };
