#!/usr/bin/env node
// scripts/codeql-gate.mjs — turns a CodeQL SARIF file into the job's verdict.
//
//   node scripts/codeql-gate.mjs codeql.sarif [--threshold 7.0]
//
// GitHub code scanning is not enabled for this (private) repository, so the
// CodeQL analysis cannot upload its alerts: ADR-080 runs the CLI, keeps the
// SARIF as an artifact, and gates on the severity in it — the same judgement a
// code-scanning alert would produce, made here so the pull request is blocked
// by it.
//
// A result's severity is the rule's `security-severity` property, the CVSS
// score GitHub surfaces on its alerts. `security-extended` assigns one to every
// security query; a result carrying no score falls back to its SARIF level
// (error — 7.0, warning — 5.0, note — 0), so an error-level finding without a
// score is not silently dropped.
//
// High is 7.0 and above (the CVSS band, the same line Trivy is given with
// `--severity HIGH,CRITICAL`). The table printed here is also written to
// $GITHUB_STEP_SUMMARY when the run sets it.
import { appendFileSync, readFileSync } from 'node:fs';

const HIGH = 7.0;

const files = [];
let threshold = HIGH;

for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index];
  if (argument === '--threshold') {
    index += 1;
    threshold = Number(process.argv[index]);
  } else if (argument.startsWith('--threshold=')) {
    threshold = Number(argument.slice('--threshold='.length));
  } else if (argument === '--') {
    files.push(...process.argv.slice(index + 1));
    break;
  } else {
    files.push(argument);
  }
}

if (files.length === 0) files.push('codeql.sarif');

if (!Number.isFinite(threshold)) {
  console.error('codeql-gate: --threshold needs a number');
  process.exit(2);
}

function scoreOf(rule, level) {
  const declared = rule?.properties?.['security-severity'];
  const parsed = Number.parseFloat(declared);
  if (Number.isFinite(parsed)) return parsed;
  if (level === 'error') return HIGH;
  if (level === 'warning') return 5;
  return 0;
}

const findings = [];
let analysed = 0;

for (const file of files) {
  let log;
  try {
    log = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`codeql-gate: cannot read ${file}: ${error.message}`);
    process.exit(2);
  }

  for (const run of log.runs ?? []) {
    const rules = run.tool?.driver?.rules ?? [];
    for (const result of run.results ?? []) {
      analysed += 1;
      const rule =
        result.rule ??
        rules.find((candidate) => candidate.id === result.ruleId) ??
        (Number.isInteger(result.ruleIndex) ? rules[result.ruleIndex] : undefined);
      const location = result.locations?.[0]?.physicalLocation;
      findings.push({
        score: scoreOf(rule, result.level),
        rule: result.ruleId ?? rule?.id ?? '(unknown rule)',
        where: location?.artifactLocation?.uri ?? '(no location)',
        line: location?.region?.startLine ?? 0,
        message: (result.message?.text ?? '').split('\n')[0],
        suppressed: Array.isArray(result.suppressions) && result.suppressions.length > 0,
      });
    }
  }
}

findings.sort((left, right) => right.score - left.score);
const failing = findings.filter((finding) => !finding.suppressed && finding.score >= threshold);

const rows = [
  `| Severity | Rule | Location | Message |`,
  `| --- | --- | --- | --- |`,
  ...findings.map(
    (finding) =>
      `| ${finding.suppressed ? 'suppressed' : finding.score.toFixed(1)} | \`${finding.rule}\` | ${finding.where}:${finding.line} | ${finding.message.replace(/\|/g, '\\|').slice(0, 120)} |`,
  ),
];

console.log(`codeql-gate: ${analysed} result(s) in ${files.length} file(s), threshold ${threshold.toFixed(1)}`);
if (findings.length === 0) console.log('codeql-gate: no results');
for (const finding of findings) {
  const band = finding.suppressed ? 'suppressed' : finding.score >= threshold ? 'HIGH' : 'below';
  console.log(`  ${band.padEnd(10)} ${finding.score.toFixed(1)}  ${finding.rule}  ${finding.where}:${finding.line}`);
}

const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) {
  appendFileSync(
    summary,
    [
      '### CodeQL',
      '',
      `Analysed ${files.length} SARIF file(s), ${analysed} result(s); fails at ${threshold.toFixed(1)} and above.`,
      '',
      ...rows,
      '',
    ].join('\n'),
  );
}

if (failing.length > 0) {
  for (const finding of failing) {
    console.error(`::error file=${finding.where},line=${finding.line}::${finding.rule} (${finding.score.toFixed(1)}) ${finding.message}`);
  }
  console.error(`codeql-gate: ${failing.length} result(s) at or above ${threshold.toFixed(1)}`);
  process.exit(1);
}

console.log(`codeql-gate: nothing at or above ${threshold.toFixed(1)}`);
