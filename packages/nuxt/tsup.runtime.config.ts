import { defineConfig } from 'tsup';

// The runtime files are loaded by Nuxt and Nitro, which resolve `#app`, `h3`,
// `nitropack/runtime` and the LogTide packages themselves: transpile each file
// on its own and keep every import as it is.
export default defineConfig({
  entry: ['src/runtime/*.ts', '!src/runtime/*.d.ts'],
  outDir: 'dist/runtime',
  format: ['esm'],
  bundle: false,
  dts: false,
  clean: false,
  sourcemap: false,
});
