import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/react.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  external: ['@logtide/types', '@logtide/core', 'web-vitals', 'react', 'react/jsx-runtime'],
});
