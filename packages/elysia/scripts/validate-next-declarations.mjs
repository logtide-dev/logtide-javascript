import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';

const fixtureConfigPath = 'tests/fixtures/next-declarations-consumer/tsconfig.json';
const declarationPaths = ['dist/next.d.ts', 'dist/next.d.cts'];

function readCompilerOptions(configPath) {
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));

  return ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath)).options;
}

function moduleSpecifiers(sourceFile) {
  const specifiers = new Set();

  function addSpecifier(node) {
    if (node && ts.isStringLiteral(node)) specifiers.add(node.text);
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

export function validateNextDeclarations(paths = declarationPaths, fixtureConfig = fixtureConfigPath) {
  const compilerOptions = readCompilerOptions(fixtureConfig);
  const host = ts.sys;

  for (const path of paths) {
    const declaration = readFileSync(path, 'utf8');
    const sourceFile = ts.createSourceFile(path, declaration, ts.ScriptTarget.Latest, false);

    for (const specifier of moduleSpecifiers(sourceFile)) {
      const resolved = ts.resolveModuleName(specifier, resolve(path), compilerOptions, host).resolvedModule;
      if (!resolved) {
        throw new Error(`Unable to resolve ${JSON.stringify(specifier)} from ${path}`);
      }
    }
  }
}

validateNextDeclarations();
