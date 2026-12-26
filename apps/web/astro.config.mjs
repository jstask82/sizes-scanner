import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://jstask82.github.io',
  base: process.env.ASTRO_BASE ?? '/',
  output: 'static',
  devToolbar: { enabled: false },
});
