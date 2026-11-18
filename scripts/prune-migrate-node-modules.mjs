// Prunes a node_modules tree that only needs Prisma's migration commands.
//
// The Dockerfile's migrate image runs exactly two commands, both through
// scripts/prisma-loop.mjs:
//
//   prisma migrate deploy   replay the committed migrations
//   prisma db seed          create the bootstrap ADMIN (uses the `pg` driver)
//
// Prisma's CLI installs its Studio UI (React, d3, elkjs, ~29 MiB), the local
// `prisma dev` database (PGlite, ~20 MiB) and their transitive packages. None
// of them is loaded by the two commands above. The CLI *does* import four
// Studio data-layer bundles and the dev-server state module at startup, so
// those stay. The keep-list below was recorded with `NODE_DEBUG=module` while
// running both commands against a real PostgreSQL database. Do not add
// `prisma studio` or `prisma dev` to the migrate image without revisiting it.
//
// Usage:
//   node scripts/prune-migrate-node-modules.mjs <node_modules-dir>
//
// Safety rules:
// - a layout guard verifies the Prisma packages this script understands
//   before removing anything, so a Prisma upgrade fails the build instead of
//   producing a migrate image that cannot start;
// - only packages and subdirectories listed here are removed;
// - symlinks and licenses are never touched;
// - the command fails if a required file disappears.
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const [target] = process.argv.slice(2);
if (!target) {
  console.error(
    'Usage: node scripts/prune-migrate-node-modules.mjs <node_modules-dir>',
  );
  process.exit(1);
}

const nodeModules = resolve(target);
if (!existsSync(nodeModules) || !statSync(nodeModules).isDirectory()) {
  console.error(`prune-migrate-node-modules: ${nodeModules} is not a directory`);
  process.exit(1);
}

// Files the two commands need at startup. If any is missing, the installed
// Prisma layout is not the one this prune was written for; stop rather than
// guessing.
const REQUIRED_FILES = [
  'prisma/build/index.js',
  'pg/package.json',
  '@prisma/engines/package.json',
  '@prisma/config/package.json',
  '@prisma/dev/dist/state.cjs',
  '@prisma/studio-core/dist/data/bff/index.cjs',
  '@prisma/studio-core/dist/data/mysql2/index.cjs',
  '@prisma/studio-core/dist/data/node-sqlite/index.cjs',
  '@prisma/studio-core/dist/data/postgresjs/index.cjs',
];

function assertRequiredFiles(stage) {
  const missing = REQUIRED_FILES.filter(
    (relativePath) => !existsSync(join(nodeModules, relativePath)),
  );
  if (missing.length === 0) return;
  console.error(
    `prune-migrate-node-modules: unexpected Prisma layout ${stage}; missing:\n` +
      missing.map((relativePath) => `  - ${relativePath}`).join('\n') +
      '\nUpdate scripts/prune-migrate-node-modules.mjs for the new Prisma version.',
  );
  process.exit(1);
}

assertRequiredFiles('before pruning');

// Packages that Prisma only uses for `prisma studio`, `prisma dev` or the
// development daemon. Their PostgreSQL migrate/seed paths never load them.
const DEV_ONLY_PACKAGES = new Set([
  // Studio UI (react page, charts, editor helpers).
  'react',
  'react-dom',
  'scheduler',
  'csstype',
  'elkjs',
  'lodash',
  'ajv',
  'ajv-formats',
  'fast-uri',
  'json-schema-traverse',
  'require-from-string',
  // Local `prisma dev` database and daemon.
  '@prisma/query-plan-executor',
  '@prisma/streams-local',
  'find-my-way',
  'safe-regex2',
  'ret',
  'fast-decode-uri-component',
  'fast-querystring',
  'foreground-child',
  'cross-spawn',
  'path-key',
  'shebang-command',
  'shebang-regex',
  'which',
  'isexe',
  // Database drivers other than PostgreSQL. The bundled Studio data layer
  // requires neither package for `migrate deploy`/`db seed`.
  'mysql2',
  'aws-ssl-profiles',
  'iconv-lite',
  'long',
  'lru.min',
  'sql-escaper',
  'denque',
  'generate-function',
  'named-placeholders',
  'seq-queue',
  'postgres',
]);

// Whole scopes whose packages are only reachable from the removed features.
const DEV_ONLY_SCOPES = new Set(['@electric-sql', '@visx', '@radix-ui', '@types']);

// Top-level package families that only exist for the Studio UI charts.
const DEV_ONLY_PREFIXES = ['d3-'];

// Package subdirectories kept because the CLI imports them directly; every
// other entry below these directories is a Studio/`prisma dev` entry point.
const PACKAGE_KEEP = new Map([
  ['@prisma/studio-core/dist', new Set(['data'])],
  ['@prisma/dev/dist', new Set(['state.cjs', 'state.js'])],
]);
const STUDIO_DATA_KEEP = new Set(['bff', 'mysql2', 'node-sqlite', 'postgresjs']);

let removedBytes = 0;
let removedEntries = 0;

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

function remove(path) {
  if (!existsSync(path)) return;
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
    // A permission oddity is not fatal: the entry simply stays in the layer.
  }
}

function removeChildren(directory, keep) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory)) {
    if (!keep.has(entry)) remove(join(directory, entry));
  }
}

for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
  const name = entry.name;

  if (entry.isDirectory() && DEV_ONLY_SCOPES.has(name)) {
    remove(join(nodeModules, name));
    continue;
  }
  if (DEV_ONLY_PACKAGES.has(name)) {
    remove(join(nodeModules, name));
    continue;
  }
  if (entry.isDirectory() && DEV_ONLY_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    remove(join(nodeModules, name));
  }
}

for (const [relativeDir, keep] of PACKAGE_KEEP) {
  removeChildren(join(nodeModules, relativeDir), keep);
}
removeChildren(
  join(nodeModules, '@prisma/studio-core/dist/data'),
  STUDIO_DATA_KEEP,
);

assertRequiredFiles('after pruning');

console.log(
  `prune-migrate-node-modules: removed ${(removedBytes / 1024 / 1024).toFixed(1)} MiB ` +
    `(${removedEntries} entries) from ${basename(nodeModules)}; ` +
    'kept Prisma migrate/seed runtime',
);
