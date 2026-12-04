import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    // Baseline 2024: the stylesheet relies on light-dark(), CSS nesting and
    // :has(), all native from these versions on. Stating the target keeps the
    // CSS minifier from rewriting them into fallbacks nobody here needs.
    cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5'],
    chunkSizeWarningLimit: 2000,
  },
  server: { port: 5174, host: '127.0.0.1' },
  preview: { port: 4174, host: '127.0.0.1' },
});
