// Loops Prisma CLI commands over every service with a multi-file schema
// (apps/<svc>/prisma/schema/).
//
// Usage: node scripts/prisma-loop.mjs <generate | validate | migrate-dev |
//        migrate-deploy | db-seed> [svc ...] [-- <prisma args>]
//
// Arguments before `--` select services; arguments after `--` are forwarded
// verbatim to the Prisma CLI (e.g. `db:migrate -- bkdash --name init` —
// `migrate dev` asks for a migration name interactively, so pass one).
//
// Environment: for migrate commands the service connection string is read from
// `<SVC>_DATABASE_URL` (e.g. `BKDASH_DATABASE_URL` for the template app) and
// injected into the child as `DATABASE_URL`, which the per-app
// apps/<svc>/prisma.config.ts reads. If the repo root contains a `.env` file,
// its KEY=VALUE lines are loaded first (without overriding real environment
// variables), so local development needs no exports.
//
// The migrate dev command creates/commits the migration files of a service;
// `migrate deploy` replays committed migrations (CI and containers).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

const COMMANDS = {
  generate: ['generate'],
  validate: ['validate'],
  'migrate-dev': ['migrate', 'dev'],
  'migrate-deploy': ['migrate', 'deploy'],
  'db-seed': ['db', 'seed'],
};

const command = process.argv[2];
if (!(command in COMMANDS)) {
  console.error(
    `Usage: node scripts/prisma-loop.mjs <${Object.keys(COMMANDS).join(' | ')}> [svc ...]`,
  );
  process.exit(1);
}
const [prismaCommand, ...prismaArgs] = COMMANDS[command];
const wantsDatabaseUrl = command === 'db-seed' || command.startsWith('migrate-');

// `--` splits service selection from arguments forwarded verbatim to Prisma:
// node scripts/prisma-loop.mjs <command> [svc ...] [-- <prisma args ...>]
const args = process.argv.slice(3);
const separator = args.indexOf('--');
const forwardedArgs = separator === -1 ? [] : args.slice(separator + 1);
const serviceArgs = separator === -1 ? args : args.slice(0, separator);

// Service discovery: every app that has already been "scaffolded" with a
// multi-file schema directory. Explicit args narrow the loop.
const appsDir = join(process.cwd(), 'apps');
const services = existsSync(appsDir)
  ? readdirSync(appsDir)
      .filter((name) =>
        statSync(join(appsDir, name)).isDirectory() &&
        existsSync(join(appsDir, name, 'prisma', 'schema')),
      )
      .sort()
  : [];

if (services.length === 0) {
  console.error('prisma-loop — no apps with prisma/schema found in apps/');
  process.exit(1);
}

const selected = serviceArgs.length > 0
  ? serviceArgs.filter((name) => {
      if (!services.includes(name)) {
        console.error(`prisma-loop — app "${name}" has no apps/${name}/prisma/schema`);
        return false;
      }
      return true;
    })
  : services;

if (selected.length === 0) {
  console.error('prisma-loop — nothing selected');
  process.exit(1);
}

// Root `.env` (gitignored) holds local dev connection strings; real
// environment variables always win.
const rootEnv = join(process.cwd(), '.env');
if (existsSync(rootEnv)) {
  for (const line of readFileSync(rootEnv, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!(key in process.env)) {
      process.env[key] = trimmed.slice(eq + 1).trim();
    }
  }
}

const prismaPkg = dirname(require.resolve('prisma/package.json'));
const prismaCli = join(prismaPkg, 'build', 'index.js');

const failures = [];
for (const service of selected) {
  const cwd = join(appsDir, service);
  const env = { ...process.env };

  if (wantsDatabaseUrl) {
    const connectionVarName = `${service.toUpperCase()}_DATABASE_URL`;
    const url = process.env[connectionVarName];
    if (!url) {
      console.error(
        `prisma-loop — ${service}: ${connectionVarName} is required for "${command}" ` +
          `(set it in the environment or in the repo-root .env)`,
      );
      failures.push(service);
      continue;
    }
    env.DATABASE_URL = url;
  }

  console.log(`prisma-loop — ${command} ${service}`);
  const result = spawnSync(process.execPath, [prismaCli, prismaCommand, ...prismaArgs, ...forwardedArgs], {
    stdio: 'inherit',
    cwd,
    env,
  });

  if (result.status !== 0) {
    console.error(`prisma-loop — ${command} ${service} failed (exit ${result.status})`);
    failures.push(service);
  }
}

if (failures.length > 0) {
  console.error(`prisma-loop — failed services: ${failures.join(', ')}`);
  process.exit(1);
}
console.log(`prisma-loop — ${command} ok for: ${selected.join(', ')}`);
