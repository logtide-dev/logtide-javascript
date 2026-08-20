import { createRequire } from 'node:module';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const elysiaPeer = require.resolve('elysia');

export default defineConfig({
  resolve: {
    // A published package resolves its bare `elysia` import from the consuming app's peer.
    // The workspace symlink exposes @logtide/elysia's Elysia 1 devDependency instead, so
    // model consumer resolution explicitly rather than relying on Vite's global dedupe.
    alias: {
      elysia: elysiaPeer,
    },
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
