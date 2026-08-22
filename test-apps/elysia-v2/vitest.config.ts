import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const elysiaPeer = fileURLToPath(import.meta.resolve('elysia'));

export default defineConfig({
  resolve: {
    // A published package resolves its bare `elysia` import from the consuming app's peer.
    // The workspace symlink exposes @logtide/elysia's Elysia 1 devDependency instead, so
    // model consumer resolution explicitly rather than relying on Vite's global dedupe.
    alias: [
      // Match only the bare runtime import. Elysia subpath imports retain their own exports.
      { find: /^elysia$/, replacement: elysiaPeer },
    ],
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
