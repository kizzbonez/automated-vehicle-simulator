import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The Vite dev server (port 5173) proxies REST and WebSocket traffic to the
// Express backend (port 3001). In production the backend serves dist/client.
export default defineConfig({
  root: 'client',
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      // xfwd: pass the real client address (X-Forwarded-For) so per-IP sign-in limits and the
      // audit log see each classmate, not 127.0.0.1 for everyone.
      '/api': { target: 'http://localhost:3001', xfwd: true },
      '/ws': { target: 'ws://localhost:3001', ws: true, xfwd: true },
    },
  },
  build: {
    outDir: '../dist/client',
    emptyOutDir: true,
    chunkSizeWarningLimit: 5000,
  },
});
