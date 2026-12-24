import { defineConfig } from 'tsdown'

const isDev = process.argv.includes('--watch') || process.argv.includes('-w')

export default defineConfig({
  entry: {
    index: './src/index.ts',
    meta: './src/meta/index.ts',
    renderers: './src/renderers/index.ts',
    stage: './src/stage.ts',
    'storage-idb': './src/storageIdb.ts',
    compat: './src/compat.ts',
  },
  format: ['esm', 'cjs'],
  target: 'es2020',
  platform: 'browser',
  outDir: 'dist',
  fixedExtension: true,
  clean: true,
  dts: true,
  sourcemap: true,
  minify: !isDev,
})
