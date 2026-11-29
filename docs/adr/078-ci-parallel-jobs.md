# 078 — Parallel pull-request jobs, a protected main, and Dependabot

Status: accepted (M7.1)

## Context

ADR-008 chose one `verify` job that ran the eight scripts in order, on the
argument that everything except the integration suite took seconds and a
single job kept failure attribution obvious. That held when the repository
had one service and a handful of tests. By M7 it has nine services, 603 unit
tests, three integration shards, a boot smoke over real containers and a
Kustomize validation job. The `verify` job now bundles lint, typecheck, unit
tests, build and schema validation: a slow unit suite delays the lint verdict,
and a red lint result does not stop the build from burning another two
minutes. Nothing on `main` requires a PR either, so a direct push is accepted
by the branch while the pipeline is still running.

M7.1 asks for the pipeline split into parallel jobs (lint and typecheck; unit
tests; integration with Testcontainers; build of all services; Kustomize with
kubeconform; npm cache), weekly Dependabot for dependencies and Actions, and
a protected `main` with required checks and mandatory pull requests where the
plan allows it. It also asks for the target duration to be recorded here.

## Decision

1. **Six parallel jobs, one script gate each.** `Lint and typecheck`,
   `Unit tests`, `Integration (INT1|INT2|INT3)`, `Build` (which also runs
   `prisma:validate`), `Boot smoke (e2e)` and `Kustomize (render +
   kubeconform)`. Each job installs with `npm ci` and regenerates the
   gitignored Prisma clients before its own gate (ADR-002), so no job depends
   on another's workspace. A red lint check now reports in about 1m20s
   instead of queueing behind the build.

2. **Every job carries the npm cache.** `actions/setup-node` with
   `cache: npm`, keyed on `package-lock.json`. The per-job `npm ci` is what
   the cache makes cheap; without it the split would pay six cold installs.

3. **`prisma:validate` rides with the build.** Both steps read the same
   generated clients and neither starts a container, so a separate job would
   add a checkout and an install for one command.

4. **Timeouts per job, sized to the measured runtime.** 15 minutes for lint,
   unit and build; 25 for the integration shards; 30 for the boot smoke;
   10 for Kustomize. A wedged run is cut, a normal one has several times its
   measured duration as headroom.

5. **`main` requires a pull request and the eight checks, with zero required
   approvals.** The check list is the job names above (`Integration (INT1)`
   etc. are three separate contexts from the matrix). Zero approvals is
   deliberate: this is a single-developer repository, GitHub forbids
   approving one's own PR, and a one-approval rule would make the protected
   branch permanently unmergeable. `strict: true` requires the branch to be
   up to date with `main`; linear history is on and the merge method is
   squash, matching the existing history (one commit per item).

   `enforce_admins: true` is not optional here, and the first probe proved
   why: with admins exempt, a pull request whose unit check was red merged
   through the API because the repository's only account is an admin. A
   branch rule that its only user can bypass is advisory, not protection.

6. **Dependabot, weekly, two ecosystems.** `npm` at the repository root (one
   lockfile, no workspaces) and `github-actions` for the pinned actions.
   Patch and minor npm updates arrive as one grouped PR because they pass the
   same gates; a major keeps its own PR so a breaking upgrade is reviewed
   alone. `open-pull-requests-limit: 5`.

7. **Target duration: the full required check set reports green within 15
   minutes of the push.** Measured: 5m39s wall clock for the green set on PR
   #28 (slowest job: the boot smoke at 5m4s; lint, unit, build and Kustomize
   report in about 1m20s). The number is a wall-clock target for the job
   chain, not a sum — the jobs run concurrently.

## Consequences

- A pull request gets its first verdict (lint, typecheck, unit, build,
  Kustomize) in under two minutes instead of waiting for the containers.
- Six installs per push instead of one; the npm cache and GitHub's runner
  image keep each around 40–60 s. The trade is CPU minutes for wall-clock
  latency, which is the metric the task asks to bound.
- The required-check list is name-based. Renaming a job silently removes it
  from the protection unless the branch rule is updated in the same change;
  the job names are therefore part of this ADR.
- Dependabot PRs are ordinary PRs under the same protection: a green grouped
  minor/patch update can be squash-merged without local work, a major cannot
  bypass the gates.
- Administrators are enforced too: an emergency merge now needs the rule
  switched off deliberately (one API call, visible in the audit trail)
  instead of happening by accident, which is the trade the requirement
  demands.
- ADR-008's single-job decision is superseded; its version/cache and
  "no service containers" decisions still hold and are restated in the
  workflow.
