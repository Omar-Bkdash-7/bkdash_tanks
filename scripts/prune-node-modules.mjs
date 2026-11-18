// Prunes files from a production node_modules tree that are never loaded at
// runtime: source maps, TypeScript declarations, package documentation,
// alternate builds of packages with several entry points and, for a
// single-database deployment, every Prisma query compiler flavour except the
// one the generated client imports.
//
// Usage:
//   node scripts/prune-node-modules.mjs <node_modules-dir> [options]
//
// Options:
//   --providers=postgresql,mysql   database providers the runtime must keep.
//                                  Default: detect them from
//                                  apps/*/prisma/schema/*.prisma in the
//                                  repository root (process.cwd()). If no
//                                  schema is found, every compiler is kept.
//   --repo-root=<dir>              repository root used for detection.
//
// The Dockerfile's production-dependencies stage runs this once, so the layer
// that is copied into every service image contains only runtime files. It is
// deliberately a plain Node script: no extra build dependency, no network.
//
// Safety rules:
// - symlinks are left untouched (never followed or removed);
// - license/notice files are preserved;
// - only well-known non-runtime file kinds, directories and alternate package
//   entry points are removed (the latter are documented in the table below);
// - package.json files, JavaScript, JSON, WASM and native binaries stay.
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [target, ...options] = process.argv.slice(2);
if (!target) {
  console.error(
    'Usage: node scripts/prune-node-modules.mjs <node_modules-dir> ' +
      '[--providers=postgresql,...] [--repo-root=<dir>]',
  );
  process.exit(1);
}

const nodeModules = resolve(target);
if (!existsSync(nodeModules) || !statSync(nodeModules).isDirectory()) {
  console.error(`prune-node-modules: ${nodeModules} is not a directory`);
  process.exit(1);
}

const option = (name) => {
  const prefix = `--${name}=`;
  const found = options.find((value) => value.startsWith(prefix));
  return found === undefined ? undefined : found.slice(prefix.length);
};

const repoRoot = resolve(option('repo-root') ?? process.cwd());
const explicitProviders = option('providers')
  ?.split(',')
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);

// Database providers whose Prisma query compiler must remain available. Only
// the values that can appear in a datasource `provider = "..."` are
// considered, so generator providers such as "prisma-client" are ignored.
const DATABASE_PROVIDERS = new Set([
  'postgresql',
  'postgres',
  'mysql',
  'sqlite',
  'sqlserver',
  'cockroachdb',
  'mongodb',
]);

function detectProviders() {
  const appsDir = join(repoRoot, 'apps');
  const found = new Set();
  if (!existsSync(appsDir)) return found;

  for (const app of readdirSync(appsDir)) {
    const schemaDir = join(appsDir, app, 'prisma', 'schema');
    if (!existsSync(schemaDir) || !statSync(schemaDir).isDirectory()) continue;

    for (const file of readdirSync(schemaDir)) {
      if (!file.endsWith('.prisma')) continue;
      const text = readFileSync(join(schemaDir, file), 'utf8');
      for (const match of text.matchAll(/provider\s*=\s*"([^"]+)"/g)) {
        if (DATABASE_PROVIDERS.has(match[1])) found.add(match[1]);
      }
    }
  }
  return found;
}

const providers = new Set(explicitProviders ?? detectProviders());

// Packages that publish several mutually exclusive entry points. The paths
// below are alternate metadata sets, browser bundles or TypeScript sources
// that this repository never imports. The root entry, its CommonJS
// counterpart and the `min`/`es6` files those entries load stay, so both
// module systems keep working. libphonenumber-js is only imported by the
// auth contact normalizer through the package root.
const PACKAGE_RUNTIME_PRUNES = new Map([
  [
    'libphonenumber-js',
    [
      'source',
      'es6-modern',
      'max',
      'mobile',
      'bundle',
      'metadata.max.json',
      'metadata.max.json.js',
      'metadata.full.json',
      'metadata.full.json.js',
      'metadata.mobile.json',
      'metadata.mobile.json.js',
      'examples.mobile.json',
      'examples.mobile.json.js',
    ],
  ],
]);

// Directories that only carry development material. They are removed only
// when the surrounding package.json does not reference them, which keeps a
// package that ships runtime fixtures under such a name intact.
const DEVELOPMENT_DIRECTORIES = new Set([
  'test',
  'tests',
  '__tests__',
  '__mocks__',
  'docs',
  'examples',
  'example',
]);

const isLicense = (name) =>
  /^(licen[sc]e|notice|copying|unlicense)([.-]|$)/i.test(name);

const isRemovableFile = (name) =>
  !isLicense(name) &&
  /\.(?:map|d\.ts|d\.mts|d\.cts|md|markdown)$/i.test(name);

// A package-specific prune below is safe only while the repository imports
// the package's root entry. If any source file imports a subpath
// (`libphonenumber-js/max`, …), keep every alternate build.
function repositoryImportsSubpath(packageName) {
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const needle = new RegExp(`['"]${escaped}/`);
  const sourceFile = /\.(?:ts|mts|cts|tsx|js|mjs|cjs)$/;

  const visit = (directory) => {
    if (!existsSync(directory)) return false;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // Generated output and vendored trees cannot add a new import to the
        // service source.
        if (
          entry.name === 'node_modules' ||
          entry.name === 'dist' ||
          entry.name === 'generated'
        ) {
          continue;
        }
        if (visit(path)) return true;
      } else if (entry.isFile() && sourceFile.test(entry.name)) {
        try {
          if (needle.test(readFileSync(path, 'utf8'))) return true;
        } catch {
          // An unreadable file is not a reason to skip the prune.
        }
      }
    }
    return false;
  };

  return [join(repoRoot, 'apps'), join(repoRoot, 'libs')].some(visit);
}

// Some packages ship runtime fixtures under a development-looking directory;
// the manifest is the authority on whether a directory is referenced.
function packageReferences(packageDir, name) {
  const manifestPath = join(packageDir, 'package.json');
  if (!existsSync(manifestPath)) return false;
  const manifest = readFileSync(manifestPath, 'utf8');
  return manifest.includes(`/${name}/`) || manifest.includes(`./${name}`);
}

let removedBytes = 0;
let removedEntries = 0;

function remove(path) {
  try {
    const stats = statSync(path);
    if (stats.isDirectory()) {
      removedBytes += directorySize(path);
      rmSync(path, { recursive: true, force: true });
    } else {
      removedBytes += stats.size;
      rmSync(path, { force: true });
    }
    removedEntries += 1;
  } catch {
    // A concurrent build or a permission oddity is not fatal: the file simply
    // stays in the layer.
  }
}

function directorySize(path) {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    try {
      total += entry.isDirectory()
        ? directorySize(child)
        : statSync(child).size;
    } catch {
      // Ignore entries that disappear while walking.
    }
  }
  return total;
}

function walk(directory) {
  const packageDir = existsSync(join(directory, 'package.json'))
    ? directory
    : undefined;

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);

    // Never follow or delete symlinks: workspace links and pnpm-style layouts
    // must not be flattened by a prune.
    if (entry.isSymbolicLink()) continue;

    if (entry.isDirectory()) {
      if (
        DEVELOPMENT_DIRECTORIES.has(entry.name) &&
        (!packageDir ||
          !packageReferences(packageDir, entry.name))
      ) {
        remove(path);
        continue;
      }
      walk(path);
      continue;
    }

    if (!entry.isFile()) continue;
    if (isRemovableFile(entry.name)) remove(path);
  }
}

walk(nodeModules);

for (const [packageName, paths] of PACKAGE_RUNTIME_PRUNES) {
  const packageDir = join(nodeModules, packageName);
  if (!existsSync(packageDir)) continue;
  if (repositoryImportsSubpath(packageName)) continue;
  for (const relativePath of paths) {
    remove(join(packageDir, relativePath));
  }
}

// The generated client of this repository always targets PostgreSQL (one
// PostgreSQL server, one database per service) and imports exactly two
// compiler files (apps/*/src/generated/prisma/internal/class.ts):
//
//   query_compiler_fast_bg.postgresql.mjs
//   query_compiler_fast_bg.postgresql.wasm-base64.mjs
//
// Prisma ships the same compiler for every provider, in fast/small variants
// and CommonJS/ESM flavours. Keep only what the generated client imports: the
// ESM fast compiler and its base64 WASM. The raw `.wasm`, CommonJS and
// `small` files cannot be reached by this ESM runtime.
const prismaRuntime = join(nodeModules, '@prisma', 'client', 'runtime');
if (providers.size > 0 && existsSync(prismaRuntime)) {
  const compilerFile =
    /^query_compiler_(fast|small)_bg\.([a-z]+)\.(?:(wasm-base64)\.)?(js|mjs)$/;
  const rawWasm = /^query_compiler_(?:fast|small)_bg\.[a-z]+\.wasm$/;

  for (const file of readdirSync(prismaRuntime)) {
    if (rawWasm.test(file)) {
      remove(join(prismaRuntime, file));
      continue;
    }

    const match = file.match(compilerFile);
    if (!match) continue;

    const [, variant, provider, , format] = match;
    const providerKept =
      providers.has(provider) ||
      (provider === 'postgresql' && providers.has('postgres'));
    if (variant !== 'fast' || !providerKept || format !== 'mjs') {
      remove(join(prismaRuntime, file));
    }
  }
}

console.log(
  `prune-node-modules: removed ${(removedBytes / 1024 / 1024).toFixed(1)} MiB ` +
    `(${removedEntries} entries) from ${basename(nodeModules)}` +
    (providers.size > 0
      ? `; kept Prisma providers: ${[...providers].join(', ')}`
      : '; kept every Prisma provider (no schema detected)'),
);
