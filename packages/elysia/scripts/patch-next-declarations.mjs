import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const declarationPaths = ['dist/next.d.ts', 'dist/next.d.cts'];
const frameworkImport = /((?:\bfrom\s*|\bimport\s*\()['"])elysia-next(?=\/|['"])/g;

export async function patchNextDeclarations(paths = declarationPaths) {
  const patchedDeclarations = [];

  for (const path of paths) {
    const declaration = await readFile(path, 'utf8');
    const patched = declaration.replace(frameworkImport, '$1elysia');

    if (patched.includes('elysia-next')) {
      throw new Error(`Expected ${path} to contain no elysia-next references after patching`);
    }

    patchedDeclarations.push([path, patched, declaration]);
  }

  for (const [path, patched, declaration] of patchedDeclarations) {
    if (patched !== declaration) {
      await writeFile(path, patched);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await patchNextDeclarations();
}
