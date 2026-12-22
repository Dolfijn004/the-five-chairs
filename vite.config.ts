import { defineConfig } from 'vitest/config';

// Relative base so the built site works on GitHub Pages project paths
// (https://<user>.github.io/<repo>/) and on any static host.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
});
