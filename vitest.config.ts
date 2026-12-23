import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/core',
      'packages/nextjs',
      'packages/nuxt',
      'packages/sveltekit',
      'packages/hono',
      'packages/elysia',
      'packages/angular',
      'packages/ai',
    ],
  },
});
