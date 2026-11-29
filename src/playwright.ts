import { formatPageIssues } from './report.js';
import { scanPage, type PlaywrightPage, type ScanPageOptions } from './scanner.js';

export interface PlaywrightMatcherResult {
  pass: boolean;
  message: () => string;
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
 *   await page.goto('/djs', { waitUntil: 'networkidle' });
 *   await expect(page).toHaveAccurateImageSizes({ tolerance: 1 });
 * });
 * ```
 */
export const sizesMatchers = {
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
