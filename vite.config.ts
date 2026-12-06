import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';

// NT98 Console — Ultra-lean SolidJS + Vite config
// Targets: Windows, macOS, Linux, Android (iOS/iPadOS explicitly excluded)
export default defineConfig({
  base: './',
  plugins: [solidPlugin()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    target: 'es2022',
    minify: 'esbuild',
    sourcemap: false,
    outDir: 'dist',
    emptyOutDir: true,
    cssCodeSplit: false,
  },
});
