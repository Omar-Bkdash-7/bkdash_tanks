#!/usr/bin/env node
/**
 * scripts/ops/rabbitmq-definitions.mjs — export the broker's definitions
 * (exchanges, queues, bindings, users, vhosts, policies) to the backup volume
 * (M6.5).
 *
 * PostgreSQL is backed up by pg_dump; RabbitMQ is configuration, not data — the
 * messages themselves are transient, but the topology the services declare is
 * not. `GET /api/definitions` returns it in the format the management API
 * imports back, so a restore is one POST.
 *
 * Every service image carries Node, and the management API is plain HTTP with
 * basic auth: no extra image and no extra client. Writes
 * `rabbitmq-definitions-<UTC date>.json`, keeps the newest $BACKUP_KEEP files,
 * and exits 1 on a non-2xx response.
 *
 * Environment:
 *   RABBITMQ_MANAGEMENT_URL   default http://rabbitmq:15672
 *   RABBITMQ_DEFAULT_USER / RABBITMQ_DEFAULT_PASS   the broker credentials
 *   BACKUP_DIR                default /backups
 *   BACKUP_KEEP               default 7
 */
import { readdir, unlink, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

function fail(message) {
  console.error(`rabbitmq-definitions: ${message}`);
  process.exit(1);
}

const baseUrl = (process.env.RABBITMQ_MANAGEMENT_URL ?? 'http://rabbitmq:15672').replace(/\/$/, '');
const user = process.env.RABBITMQ_DEFAULT_USER;
const password = process.env.RABBITMQ_DEFAULT_PASS;
const backupDir = process.env.BACKUP_DIR ?? '/backups';
const keep = Number(process.env.BACKUP_KEEP ?? '7');

if (!user || !password) fail('RABBITMQ_DEFAULT_USER and RABBITMQ_DEFAULT_PASS are required');
if (!Number.isInteger(keep) || keep < 1) fail(`BACKUP_KEEP must be a positive integer, got ${process.env.BACKUP_KEEP}`);

const auth = Buffer.from(`${user}:${password}`).toString('base64');
const response = await fetch(`${baseUrl}/api/definitions`, {
  headers: { authorization: `Basic ${auth}`, accept: 'application/json' },
});
if (!response.ok) fail(`${baseUrl}/api/definitions answered ${response.status}`);

const body = await response.text();
try {
  JSON.parse(body);
} catch {
  fail('the management API did not return JSON');
}

const stamp = new Date().toISOString().slice(0, 10);
const target = path.join(backupDir, `rabbitmq-definitions-${stamp}.json`);
const partial = `${target}.partial`;
await writeFile(partial, body);
await rename(partial, target);

const files = (await readdir(backupDir))
  .filter((name) => /^rabbitmq-definitions-\d{4}-\d{2}-\d{2}\.json$/.test(name))
  .sort()
  .reverse();
for (const stale of files.slice(keep)) {
  await unlink(path.join(backupDir, stale));
  console.log(`pruned ${stale}`);
}

console.log(
  JSON.stringify({
    file: path.basename(target),
    bytes: Buffer.byteLength(body),
    kept: Math.min(files.length, keep),
  }),
);
