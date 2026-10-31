// Copies the canonical shared tables (prisma/common.prisma, see
// docs/design/03-common-tables.md) into every service that has a multi-file
// schema directory (apps/<svc>/prisma/schema/).
//
// The set of services is discovered from the filesystem, so scaffolding a new
// service requires no script changes: `prisma:sync-common` before
// `prisma:generate`/`prisma:validate` keeps every copy in sync.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.cwd();
const source = join(root, 'prisma', 'common.prisma');
const appsDir = join(root, 'apps');

const content = await readFile(source, 'utf8');

const entries = await readdir(appsDir, { withFileTypes: true });
const services = [];
for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const schemaDir = join(appsDir, entry.name, 'prisma', 'schema');
  try {
    await readdir(schemaDir);
    services.push(entry.name);
  } catch {
    // No prisma/schema in this app yet — skip silently.
  }
}

if (services.length === 0) {
  console.error('prisma:sync-common — no apps with prisma/schema found in apps/');
  process.exit(1);
}

const copies = services.map(async (service) => {
  const target = join(appsDir, service, 'prisma', 'schema', 'common.prisma');
  const existing = await readFile(target, 'utf8').catch(() => null);

  if (existing !== null && existing !== content) {
    console.warn(
      `prisma:sync-common — ${service}/prisma/schema/common.prisma differed; overwriting with the canonical copy`,
    );
  }
  await writeFile(target, content);
  console.log(`prisma:sync-common — synced ${target}`);
});

await Promise.all(copies);
console.log(`prisma:sync-common — synced common.prisma to: ${services.join(', ')}`);
