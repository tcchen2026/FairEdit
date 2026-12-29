import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const local = (name) => fileURLToPath(new URL(name, import.meta.url))

export default defineConfig({
  define: { __FAIREDIT_IPAD__: 'true' },
  resolve: { alias: { '@tauri-apps/api/core': local('index.ts') } },
  build: {
    target: 'safari17',
    assetsInlineLimit: 0,
    outDir: local('generated/Web'),
    emptyOutDir: true,
  },
})
