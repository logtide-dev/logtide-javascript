import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    dedupe: ['elysia'],
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
  },
});
