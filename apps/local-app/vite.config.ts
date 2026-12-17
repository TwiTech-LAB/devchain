import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const apiOrigin = `http://127.0.0.1:${process.env.VITE_API_PORT || '3000'}`;

export default defineConfig(({ command, isPreview }) => ({
  base: '/',
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  define: {
    __DEVCHAIN_DEV_API_ORIGIN__: JSON.stringify(command === 'serve' && !isPreview ? apiOrigin : ''),
  },
  server: {
    port: 5175,
    strictPort: false,
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target: apiOrigin,
        changeOrigin: true,
      },
      '/health': {
        target: apiOrigin,
        changeOrigin: true,
      },
      '/socket.io': {
        target: apiOrigin,
        ws: true,
      },
      '^/r/': {
        target: apiOrigin,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist/ui',
    emptyOutDir: true,
  },
}));
