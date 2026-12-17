import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
            !fileName.endsWith('.map') &&
            fileName !== 'precache-manifest.json' &&
            fileName !== 'sw.js'
        )
        .sort();

      const buildHash = createHash('sha256')
        .update(assetFiles.join('\n'))
        .digest('hex')
        .slice(0, 12);
      const cacheName = `imthereader-shell-${buildHash}`;

      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: JSON.stringify(assetFiles, null, 2),
      });

      const swPath = path.resolve(process.cwd(), 'public', 'sw.js');
      if (fs.existsSync(swPath)) {
        const swSource = fs
          .readFileSync(swPath, 'utf8')
          .replace(/__IMTHEREADER_SW_CACHE__/g, cacheName);
        this.emitFile({
          type: 'asset',
          fileName: 'sw.js',
          source: swSource,
        });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), offlinePrecacheManifestPlugin()],
  optimizeDeps: {
    exclude: ['pdfjs-dist'],
  },
});
