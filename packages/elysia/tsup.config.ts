import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/next.ts'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  external: ['@logtide/core', '@logtide/types', 'elysia'],
  esbuildPlugins: [
    {
      name: 'elysia-next-runtime-alias',
      setup(build) {
        build.onResolve({ filter: /^elysia-next$/ }, () => ({
          path: 'elysia',
          external: true,
        }));
      },
    },
  ],
});
