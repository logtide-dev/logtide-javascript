import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
) as {
  peerDependencies: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

describe('@logtide/elysia package manifest', () => {
  it('should not force the Elysia 2 peer stack on Elysia 1.x consumers', () => {
    // Elysia 1.x depends on @sinclair/typebox, so a required `typebox` peer
    // leaves every existing consumer with an unmet peer warning, and fails the
    // install outright under strict-peer-dependencies.
    expect(manifest.peerDependencies).toHaveProperty('typebox');
    expect(manifest.peerDependenciesMeta?.typebox?.optional).toBe(true);
  });
});
