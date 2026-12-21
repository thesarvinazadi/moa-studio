import { defineConfig } from 'vite';
export default defineConfig({
  root: 'web',
  publicDir: '../public',
  base: '/',
  build: { outDir: '../dist/web', emptyOutDir: true, rollupOptions: { output: { manualChunks: { canvas: ['@xyflow/react'], markdown: ['react-markdown'] } } } },
});
