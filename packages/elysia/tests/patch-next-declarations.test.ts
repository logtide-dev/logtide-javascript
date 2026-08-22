import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { patchNextDeclarations } from '../scripts/patch-next-declarations.mjs';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

describe('patchNextDeclarations', () => {
  it('rewrites declaration import specifiers and permits files without the alias', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'logtide-elysia-declarations-'));
    temporaryDirectories.push(directory);
    const esmPath = join(directory, 'next.d.ts');
    const cjsPath = join(directory, 'next.d.cts');

    await writeFile(esmPath, "import type { DefaultEphemeral } from 'elysia-next/types';\nimport Elysia from 'elysia-next';\nimport ElysiaCompat = require('elysia-next');\nexport { type Elysia } from 'elysia-next';\ntype ImportedElysia = import('elysia-next').Elysia;\ntype UnrelatedElysia = import('elysia-nextfoo').Elysia;\n");
    await writeFile(cjsPath, "export interface LogtideElysiaOptions { enabled: boolean }\n");

    await patchNextDeclarations([esmPath, cjsPath]);

    await expect(readFile(esmPath, 'utf8')).resolves.toBe(
      "import type { DefaultEphemeral } from 'elysia/types';\nimport Elysia from 'elysia';\nimport ElysiaCompat = require('elysia');\nexport { type Elysia } from 'elysia';\ntype ImportedElysia = import('elysia').Elysia;\ntype UnrelatedElysia = import('elysia-nextfoo').Elysia;\n"
    );
    await expect(readFile(cjsPath, 'utf8')).resolves.toBe(
      "export interface LogtideElysiaOptions { enabled: boolean }\n"
    );
  });

  it('rejects declaration output that still mentions the development alias', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'logtide-elysia-declarations-'));
    temporaryDirectories.push(directory);
    const esmPath = join(directory, 'next.d.ts');

    await writeFile(esmPath, "// elysia-next must not be published\n");

    await expect(patchNextDeclarations([esmPath])).rejects.toThrow(
      /contain no elysia-next development alias after patching/
    );
  });
});
