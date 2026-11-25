import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
  },
  server: { port: 5174, host: '127.0.0.1' },
  preview: { port: 4174, host: '127.0.0.1' },
});
