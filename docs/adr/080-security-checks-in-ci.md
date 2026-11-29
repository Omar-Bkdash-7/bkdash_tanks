# 080 — Four security scanners in CI, judged by policy files in the repository

Status: accepted (M7.3)

## Context

M7.1 gave every pull request a verdict on correctness and M7.2 one on whether it
deploys. Neither says anything about the two things a codebase accumulates
without anyone writing them: a credential that slipped into a commit, and a
dependency that was safe the day it was installed and is not today.

The repository is **private**, and GitHub code scanning is **not enabled** for
it (`/code-scanning/alerts` answers 403, "Code scanning is not enabled for this
repository"). That rules out the usual answer for the CodeQL half — the
`codeql-action` upload — as the thing that fails the job.

The task lists four checks and one requirement that shapes all of them:
*dependency scanning (`npm audit` or OSV-Scanner), image scanning (Trivy), secret
scanning (gitleaks) and CodeQL for TypeScript, failing on high severity, with
exceptions managed in a documented file.*

## Decision

1. **One workflow, four jobs, one meaning of "failed".** `security.yml` runs
   `secrets`, `dependencies`, `images` and `codeql` in parallel on every pull
   request and every push to `main`. All four fail at high or critical — CVSS
   7.0 and above — so a red security run names the same kind of problem
   whichever scanner found it. A scanner that fails on a note is a scanner
   people learn to ignore, and "security failed" stops meaning anything.

2. **gitleaks scans history, not the checkout.** `fetch-depth: 0` and
   `gitleaks git`: a credential that was committed and removed is still in every
   clone. The first run found 15 findings, all of them synthetic — a test
   pepper, truncated JWT examples in the OpenAPI document, the development key
   pair `k8s-up.sh` copies onto kind, and the NestJS boilerplate badge URL — and
   `security/gitleaks.toml` allowlists those **paths** with a description each.
   A path, not a line, because the finding sits in commits whose line numbers no
   longer match; a `gitleaks:allow` added today would not silence it.

3. **Dependencies: `npm audit` plus a gate script, not a scanner binary.** The
   task allows either. `npm audit` answers from `package-lock.json` and the
   registry — no install, no downloaded binary, and the subject is exactly the
   tree `npm ci` resolves. It cannot express what the task requires, though: it
   fails on moderate, and it has no exception file. `scripts/npm-audit-gate.mjs`
   supplies both: high and critical only, `security/audit-exceptions.json` with a
   reason and an expiry per advisory, and a table in the job summary.
   `--omit=dev` scopes the gate to what an image ships; failing the merge on the
   test toolchain's advisories would train everyone to except them in bulk.

4. **Image scanning is one image, because there is one image.** `SERVICE` is a
   build argument (ADR-007): the base, the `npm ci`, the prune and the production
   tree are identical layers in all nine services, and only the compiled `dist`
   differs. The gateway is the cheapest to build (no Prisma schema) and carries
   the shared production tree, so scanning it answers the question for the set.
   `--ignore-unfixed` is part of the policy: a CVE with no released fix cannot
   be acted on by this repository, and failing on it would keep the gate red
   until an upstream releases a patch.

5. **CodeQL runs as the CLI, and the gate reads its SARIF.** Since code scanning
   is not enabled for this private repository, `github/codeql-action` cannot
   upload. The workflow installs the pinned CodeQL CLI, creates the database with
   `--build-mode=none` (TypeScript needs no build), analyzes with
   `security-extended` and the same config document code scanning reads, and
   `scripts/codeql-gate.mjs` fails the job on any result whose
   `security-severity` is 7.0 or above. The SARIF is uploaded as an artifact, so
   the analysis is inspectable. When code scanning is enabled for the
   repository, the change is one step — `upload-sarif` and
   `security-events: write` — and the analysis, the config and the gate stay.

6. **Exceptions live in `security/`, are read by machine, and expire.** Each
   scanner's file is its own exception surface (`gitleaks.toml` allowlists,
   `audit-exceptions.json`, `trivy.ignore` with `exp:`, `codeql-config.yml`
   `query-filters`), and `security/README.md` states the rule: a real credential
   is rotated, not allowlisted; every entry states why this tree is not exposed
   and when the acceptance ends. The expiry is the enforcement — an accepted
   risk re-opens on its own instead of living in a comment nobody reads.

7. **A scan that did not run is a failure.** Both gate scripts exit 2 on an
   unreadable or errored report. `npm audit ... || true` followed by a gate is
   deliberate: the audit's exit code is not the verdict, but its absence must
   never look like a clean tree.

## Consequences

- The pull-request gate set grows by one workflow of four parallel jobs. The
  secrets and dependency jobs are seconds; the image job pays one cached build;
  CodeQL is the slowest at roughly ten minutes including the 500 MB CLI bundle.
- Secret scanning reads the whole history every run — 174 commits and 5.7 MB in
  about a second locally, so the cost is the clone, not the scan.
- The 15 historical findings are now **documented** rather than silenced: each
  allowlisted path is one reason a reviewer can check, and a new finding outside
  those paths fails the run. Nine of them were the same literal test pepper.
- Dev-dependency advisories are not gated. That is the price of `--omit=dev`;
  the alternative is a stream of exceptions for the test toolchain. Dependabot
  (M7.1) still proposes the upgrades.
- One image is scanned, not nine. A vulnerability that only reaches a service
  whose own code adds a dependency — none today, all dependencies are root-level
  — would be missed; the matrix in `images.yml` would be the place to extend.
- Trivy cannot see a base-image CVE that has no fix, by policy. The number of
  such CVEs is available in the job log for anyone who wants to watch it.
- When code scanning is enabled, the CodeQL job keeps its gate; the alerts
  surface becomes visibility, not the verdict. Two mechanisms, one verdict, and
  the verdict is the one the pull request is blocked by.
- A weekly schedule is **not** part of this: the scans run on every pull request
  and on every push to `main`, which is the traffic this repository has. A
  dependency advisory that lands on a quiet week is found by the next push.
- The first run found the gates doing their job: three real advisories in the
  production tree (body-parser, multer, effect) and eight fixable HIGHs in the
  image. Seven were fixed by taking `@nestjs/platform-express@12.6.1`; the eight
  base-image CVEs are npm's own bundled tree inside `node:24-slim` and are
  recorded with an expiry, because the image never executes npm. This is the
  cost of `--ignore-unfixed` not covering them: they are fixed upstream, just
  not in the base image the repository pins.
- The two exception files now carry real entries (one advisory, six CVEs), all
  dated 2027-02-28. They exist to be removed, and the expiry is what makes
  someone look.
