import { defineConfig } from 'vite';

/**
 * The spelling engine ships as its own bundle (D51).
 *
 * It is injected into the isolated world on first use, like axe-core. Bundling
 * it into the SDK would add ~600 KB to every bookmarklet click, and MV3 forbids
 * fetching code at runtime, so a separate package file is the only option that
 * keeps both channels honest.
 */
export default defineConfig({
  build: {
    outDir: 'dist/spelling',
    emptyOutDir: true,
    rollupOptions: {
      input: 'src/extension/spelling-entry.js',
      output: {
        format: 'iife',
        entryFileNames: 'spelling.js',
        inlineDynamicImports: true,
      },
    },
  },
});
