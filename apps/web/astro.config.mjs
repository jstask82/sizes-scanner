import sitemap from '@astrojs/sitemap';
import { defineConfig } from 'astro/config';

const base = process.env.ASTRO_BASE ?? '/';
const noindexPaths = new Set(
  ['privacy', 'legal-notice'].map((route) => `${base.replace(/\/$/, '')}/${route}`),
);

export default defineConfig({
  site: 'https://jstask82.github.io',
  base,
  output: 'static',
  integrations: [
    sitemap({
      filter: (page) => !noindexPaths.has(new URL(page).pathname.replace(/\/$/, '')),
    }),
  ],
  devToolbar: { enabled: false },
});
