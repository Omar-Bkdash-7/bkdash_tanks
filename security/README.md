# Security checks

`.github/workflows/security.yml` runs four scanners on every pull request and on
every push to `main`. Each one is judged by a file in this directory, so the
threshold and every accepted risk are visible in the pull request that changes
them.

| Check | Command (locally) | Fails on | Exceptions |
| --- | --- | --- | --- |
| Secrets | `gitleaks git --config security/gitleaks.toml .` | any finding in the **whole history** | `security/gitleaks.toml` — allowlisted paths |
| Dependencies | `npm audit --omit=dev --json > audit.json && node scripts/npm-audit-gate.mjs audit.json` | high or critical in the production tree | `security/audit-exceptions.json` |
| Image | `trivy image --severity HIGH,CRITICAL --ignore-unfixed --ignorefile security/trivy.ignore --exit-code 1 <image>` | high or critical **with a fix available** | `security/trivy.ignore` |
| Code | `node scripts/codeql-gate.mjs codeql.sarif` | CodeQL `security-severity` ≥ 7.0 | `security/codeql-config.yml` — `query-filters` |

The line is the same everywhere — high and critical, CVSS 7.0 and above — so
"it failed security" has one meaning across the four.

## Exceptions

An exception is an accepted risk with an owner, a reason and an end date. It is
not a way to get a pull request green, and the four files above are the only
places one can live.

- **A real credential is rotated, not allowlisted.** The gitleaks allowlist is
  for values that were never live: test fixtures, documentation placeholders,
  the development key pair `scripts/k8s-up.sh` copies onto a kind cluster.
- **Every entry states why this tree is not exposed**, in one sentence a
  reviewer can check, and **when it expires** (`effectiveUntil` in
  `audit-exceptions.json`, `exp:` in `trivy.ignore`). An expiry that passes
  re-opens the finding on its own, which is the point: an acceptance nobody
  revisits is a finding nobody fixed.
- **An exception on a whole path** (gitleaks) is used when the finding is in
  history and the line no longer exists. It is narrower than it sounds: a path
  is allowlisted with a description, and the path is the whole reason.
- **A CodeQL `query-filters` exclusion** needs the query id and the reason it
  cannot fire here.

Removing the entry is part of the upgrade that fixes it, not a follow-up.

## Running them locally

```bash
# secrets — the whole history, exactly as CI runs it
gitleaks git --config security/gitleaks.toml .

# dependencies — needs no install; the lockfile is the subject
npm audit --omit=dev --json > audit.json || true
node scripts/npm-audit-gate.mjs audit.json

# image — build one, scan it
docker build --build-arg SERVICE=gateway -t bkdash/gateway:security .
trivy image --severity HIGH,CRITICAL --ignore-unfixed \
  --ignorefile security/trivy.ignore --exit-code 1 bkdash/gateway:security

# code — CodeQL CLI v2.27.4, the version the workflow pins
codeql database create codeql-db --language=javascript-typescript --build-mode=none
codeql database analyze codeql-db --format=sarif-latest --output=codeql.sarif \
  --codescanning-config=security/codeql-config.yml --download
node scripts/codeql-gate.mjs codeql.sarif
```

The two gate scripts are the only code here, and both answer with a table plus
an exit code: 0 nothing above the line, 1 a finding, 2 the scan could not be
read. The third case is deliberate — a scanner that could not run must never
look like a tree that is clean.

## Why CodeQL gates on a file instead of alerts

GitHub code scanning is not enabled for this private repository, so
`github/codeql-action` cannot upload its results. The workflow runs the CodeQL
CLI instead, keeps the SARIF as an artifact and fails the job from
`scripts/codeql-gate.mjs`, which reads `security-severity` out of the same SARIF
GitHub would have turned into alerts (ADR-080).

When code scanning is enabled for the repository, the change is one step:
upload `codeql.sarif` with `github/codeql-action/upload-sarif` and a
`security-events: write` permission. The analysis, the config and the gate stay
as they are — the gate is what blocks the merge, the alert surface is what makes
a finding visible after it.

## What this does not check

- The Kubernetes manifests beyond the `prod-like must carry no Secrets` rule in
  `ci.yml`, and the cluster configuration Trivy can scan with a different
  scanner (`--scanners misconfig`) — not part of M7.3.
- Licence compliance, SBOM publication and container signing.
- The release workflow's images: `release.yml` publishes what `security.yml`
  accepted on the same commit, so there is no second build to scan.
