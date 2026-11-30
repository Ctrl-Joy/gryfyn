// Dev server: proxies /api (HTTP, SSE and the terminal WebSocket) to a running GRYFYN (GRYFYN_DEV_API).
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = process.env.GRYFYN_DEV_API ?? 'http://127.0.0.1:4100';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5190, strictPort: true, proxy: { '/api': { target: api, ws: true, changeOrigin: false } } },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, chunkSizeWarningLimit: 1500 },
});
