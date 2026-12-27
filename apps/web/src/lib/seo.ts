import { author, version } from '../../../../package.json';

export const siteMeta = {
  name: 'sizes-scanner',
  author,
  version,
  locale: 'en_US',
  themeColor: '#151818',
  repoUrl: 'https://github.com/jstask82/sizes-scanner',
  licenseUrl: 'https://github.com/jstask82/sizes-scanner/blob/main/LICENSE',
  ogImagePath: 'og-image.png',
  ogImageType: 'image/png',
  ogImageWidth: 1200,
  ogImageHeight: 630,
  ogImageAlt:
    'sizes-scanner preview card showing an HTML sizes audit result with zero drift and derived srcset widths',
} as const;

export function sitePath(route: string, base: string = import.meta.env.BASE_URL): string {
  return `${base.replace(/\/$/, '')}/${route.replace(/^\//, '')}`;
}

export function absoluteSiteUrl(
  route: string,
  site: URL | undefined,
  fallbackUrl: URL,
  base: string = import.meta.env.BASE_URL,
): string {
  return new URL(sitePath(route, base), site ?? fallbackUrl).href;
}

export function canonicalPageUrl(url: URL, site: URL | undefined): string {
  const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  return new URL(pathname, site ?? url).href;
}
