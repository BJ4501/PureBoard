import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [
    tailwindcss(),
    {
      name: 'preserve-embed-directory',
      closeBundle() {
        const directory = resolve(import.meta.dirname, '../internal/web/dist');
        mkdirSync(directory, { recursive: true });
        writeFileSync(resolve(directory, '.gitkeep'), '\n');
      },
    },
  ],
  build: {
    outDir: '../internal/web/dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    proxy: { '/api': 'http://127.0.0.1:8080', '/healthz': 'http://127.0.0.1:8080' },
  },
});
