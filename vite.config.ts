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
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/node_modules/')) {
            return 'vendor-solid-tauri';
          }
          if (
            normalized.includes('/src/crypto/pureQrDecoder') ||
            normalized.includes('/src/components/QrScannerInput') ||
            normalized.includes('/src/components/QrMatrixSvg')
          ) {
            return 'qr-codec';
          }
          if (
            normalized.includes('/src/bridge/webrtcPeerMesh') ||
            normalized.includes('/src/bridge/liveMediaWebAudio') ||
            normalized.includes('/src/bridge/deviceManager') ||
            normalized.includes('/src/bridge/popoutWindowManager') ||
            normalized.includes('/src/bridge/nativeCaptureClient')
          ) {
            return 'media-webrtc';
          }
          if (
            normalized.includes('/src/bridge/liveRelayClient') ||
            normalized.includes('/src/bridge/identityVault') ||
            normalized.includes('/src/state/callAndSocialDomain') ||
            normalized.includes('/src/crypto/')
          ) {
            return 'crypto-relay';
          }
          if (normalized.includes('/src/state/')) {
            return 'state-store';
          }
          return undefined;
        },
      },
    },
  },
});
