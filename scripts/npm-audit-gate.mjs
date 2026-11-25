#!/usr/bin/env node
// scripts/npm-audit-gate.mjs — the dependency gate of .github/workflows/security.yml.
//
//   npm audit --omit=dev --json > audit.json
//   node scripts/npm-audit-gate.mjs audit.json
//
// `npm audit` answers with the advisories the registry knows about the exact
// tree package-lock.json resolves; this script is the judgement on top of it,
// because the workflow needs three things `npm audit`'s own exit code cannot
// give:
//
// - one threshold, high and critical (the same line Trivy is given with
//   `--severity HIGH,CRITICAL`), including the advisories a package inherits
//   from its own dependencies;
// - exceptions from a file in git — security/audit-exceptions.json — each with
//   the reason it is accepted and the date it expires, so an accepted risk is
//   revisited instead of forgotten;
// - a readable result: the table printed here also lands in the job summary.
//
// A scan that could not run is a failure, not a pass: an unreadable report or
// an npm error exits 2 and never reads as "nothing found".
import { appendFileSync, readFileSync } from 'node:fs';

const SEVERITIES = new Set(['high', 'critical']);

const [reportPath = 'audit.json', exceptionsPath = 'security/audit-exceptions.json'] =
  process.argv.slice(2);

function readJson(path, what) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    console.error(`npm-audit-gate: cannot read the ${what} (${path}): ${error.message}`);
    process.exit(2);
  }
}

const report = readJson(reportPath, 'audit report');
if (report.error) {
  console.error(`npm-audit-gate: npm audit failed: ${JSON.stringify(report.error)}`);
  process.exit(2);
}

const exceptionsFile = readJson(exceptionsPath, 'exceptions file');
const today = new Date().toISOString().slice(0, 10);
const exceptions = new Map();
const expired = [];

for (const exception of exceptionsFile.exceptions ?? []) {
  if (!exception.advisory || !exception.reason) {
    console.error('npm-audit-gate: every exception needs an "advisory" and a "reason"');
    process.exit(2);
  }
  if (exception.until && exception.until < today) {
    expired.push(exception);
    continue;
  }
  exceptions.set(exception.advisory, exception);
}

// One row per advisory, not per package: a transitive package often appears
// under several dependants, and the advisory is what gets fixed or excepted.
const advisories = new Map();
for (const [name, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
  for (const via of vulnerability.via ?? []) {
    if (typeof via !== 'object' || !via.url) continue;
    const id = via.url.split('/').pop();
    const existing = advisories.get(id);
    if (existing) {
      existing.packages.add(name);
      continue;
    }
    advisories.set(id, {
      id,
      title: via.title ?? '(no title)',
      severity: vulnerability.severity ?? via.severity ?? 'unknown',
      packages: new Set([name]),
    });
  }
}

const rows = [...advisories.values()]
  .sort((left, right) => (SEVERITIES.has(right.severity) ? 1 : 0) - (SEVERITIES.has(left.severity) ? 1 : 0))
  .map((advisory) => ({
    ...advisory,
    exception: exceptions.get(advisory.id),
  }));

const failing = rows.filter((row) => SEVERITIES.has(row.severity) && !row.exception);

console.log(`npm-audit-gate: ${rows.length} advisor${rows.length === 1 ? 'y' : 'ies'}, ${exceptions.size} exception(s)`);
for (const row of rows) {
  const state = row.exception ? 'excepted' : SEVERITIES.has(row.severity) ? 'FAIL' : 'below';
  console.log(`  ${state.padEnd(9)} ${row.severity.padEnd(9)} ${row.id}  ${row.title}  [${[...row.packages].join(', ')}]`);
}
for (const exception of expired) {
  console.log(`  expired   ${exception.advisory}  ${exception.reason}`);
}

const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) {
  appendFileSync(
    summary,
    [
      '### Dependencies (npm audit)',
      '',
      ...(rows.length === 0
        ? ['No advisory matched the production tree.']
        : [
            '| Advisory | Severity | Packages | State |',
            '| --- | --- | --- | --- |',
            ...rows.map(
              (row) =>
                `| [${row.id}](https://github.com/advisories/${row.id}) | ${row.severity} | ${[...row.packages].join(', ')} | ${row.exception ? `excepted until ${row.exception.until ?? 'no date'}` : 'fails the job'} |`,
            ),
          ]),
      ...(expired.length > 0
        ? ['', `Expired exceptions (reported again): ${expired.map((entry) => entry.advisory).join(', ')}`]
        : []),
      '',
    ].join('\n'),
  );
}

if (failing.length > 0) {
  for (const row of failing) {
    console.error(`::error::${row.severity} ${row.id} in ${[...row.packages].join(', ')} — ${row.title}`);
  }
  console.error(`npm-audit-gate: ${failing.length} high or critical advisor${failing.length === 1 ? 'y' : 'ies'} not excepted`);
  process.exit(1);
}

console.log('npm-audit-gate: nothing high or critical without an exception');
