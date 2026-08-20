import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const declarationPaths = ['dist/next.d.ts', 'dist/next.d.cts'];
const developmentAlias = 'elysia-next';
const publishedSpecifier = 'elysia';

function isDevelopmentAlias(specifier) {
  return specifier === developmentAlias || specifier.startsWith(`${developmentAlias}/`);
}

function aliasReplacement(specifier) {
  return specifier === developmentAlias
    ? publishedSpecifier
    : `${publishedSpecifier}${specifier.slice(developmentAlias.length)}`;
}

function aliasSpecifiers(sourceFile) {
  const specifiers = [];

  function addSpecifier(node) {
    if (!node || !ts.isStringLiteral(node) || !isDevelopmentAlias(node.text)) return;

    const start = node.getStart(sourceFile) + 1;
    const end = node.getEnd() - 1;
    specifiers.push({ start, end, replacement: aliasReplacement(node.text) });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      addSpecifier(node.moduleSpecifier);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      addSpecifier(node.argument.literal);
    } else if (ts.isExternalModuleReference(node)) {
      addSpecifier(node.expression);
    }

    ts.forEachChild(node, visit);
  }

  ts.forEachChild(sourceFile, visit);
  return specifiers;
}

function patchDeclaration(declaration) {
  const sourceFile = ts.createSourceFile('next.d.ts', declaration, ts.ScriptTarget.Latest, false);
  const replacements = aliasSpecifiers(sourceFile);

  return replacements
    .reverse()
    .reduce(
      (patched, { start, end, replacement }) =>
        `${patched.slice(0, start)}${replacement}${patched.slice(end)}`,
      declaration
    );
}

function hasDevelopmentAlias(declaration) {
  const sourceFile = ts.createSourceFile('next.d.ts', declaration, ts.ScriptTarget.Latest, false);
  return aliasSpecifiers(sourceFile).length > 0;
}

export async function patchNextDeclarations(paths = declarationPaths) {
  const patchedDeclarations = [];

  for (const path of paths) {
    const declaration = await readFile(path, 'utf8');
    const patched = patchDeclaration(declaration);

    if (hasDevelopmentAlias(patched)) {
      throw new Error(`Expected ${path} to contain no elysia-next module specifiers after patching`);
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
