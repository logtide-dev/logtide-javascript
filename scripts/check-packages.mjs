#!/usr/bin/env node
/**
 * Packed tarball check. For every publishable package, list what `npm pack`
 * would ship and verify that each path named by main / module / types / bin /
 * exports exists in it, and that every file a built entry resolves at runtime
 * (`resolve('./runtime/...')`, the way the Nuxt module loads its plugins) is
 * shipped too. Run after `pnpm build`.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const packagesDir = join(root, 'packages');
let failures = 0;

function declared(pkg) {
  const out = new Set();
  const add = (p) => typeof p === 'string' && out.add(posix.normalize(p.replace(/^\.\//, '')));
  const walk = (v) => {
    if (typeof v === 'string') add(v);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  ['main', 'module', 'types', 'typings'].forEach((k) => add(pkg[k]));
  walk(pkg.bin);
  walk(pkg.exports);
  return [...out];
}

for (const dir of readdirSync(packagesDir)) {
  const pkgPath = join(packagesDir, dir, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (pkg.private) continue;

  const cwd = join(packagesDir, dir);
  const packed = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd, encoding: 'utf8', shell: process.platform === 'win32' }),
  )[0];
  const files = new Set(packed.files.map((f) => f.path));
  const missing = [];

  for (const p of declared(pkg)) {
    if (p.includes('*')) {
      const re = new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.+') + '$');
      if (![...files].some((f) => re.test(f))) missing.push(`${p} (no file matches)`);
    } else if (!files.has(p)) {
      missing.push(p);
    }
  }

  // files a built entry resolves at runtime
  for (const f of files) {
    if (!/^dist\/[^/]+\.(c|m)?js$/.test(f)) continue;
    const src = readFileSync(join(cwd, f), 'utf8');
    for (const m of src.matchAll(/resolve\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g)) {
      const target = posix.normalize(posix.join(posix.dirname(f), m[1]));
      const candidates = [target, `${target}.js`, `${target}.mjs`, `${target}.cjs`, `${target}/index.js`];
      if (!candidates.some((c) => files.has(c))) missing.push(`${target} (resolved by ${f})`);
    }
  }

  if (missing.length) {
    failures++;
    console.error(`FAIL ${pkg.name}: not in the tarball:\n  ${missing.join('\n  ')}`);
  } else {
    console.log(`ok   ${pkg.name} (${files.size} files)`);
  }
}

if (failures) process.exit(1);
