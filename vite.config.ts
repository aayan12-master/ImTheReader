import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function offlinePrecacheManifestPlugin(): Plugin {
  return {
    name: 'imthereader-offline-precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const assetFiles = Object.keys(bundle)
        .filter(
          (fileName) =>
            !fileName.endsWith('.map') && fileName !== 'precache-manifest.json'
        )
        .sort();

      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: JSON.stringify(assetFiles, null, 2),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), offlinePrecacheManifestPlugin()],
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
});
