import { readFile, writeFile } from 'node:fs/promises';

await Promise.all(
  ['dist/next.d.ts', 'dist/next.d.cts'].map(async (path) => {
    const declaration = await readFile(path, 'utf8');
    const patched = declaration.replaceAll('elysia-next', 'elysia');

    if (patched === declaration) {
      throw new Error(`Expected ${path} to reference the elysia-next development alias`);
    }

    await writeFile(path, patched);
  })
);
