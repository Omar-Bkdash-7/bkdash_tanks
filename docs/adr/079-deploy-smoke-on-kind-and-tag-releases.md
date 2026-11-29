# 079 — A deployment smoke on kind per pull request, and releases cut from tags

Status: accepted (M7.2)

## Context

M7.1 gave every pull request a verdict in under six minutes: lint, typecheck,
603 unit tests, three integration shards, a boot smoke over Testcontainers and
a Kustomize render. Every one of those runs inside a Node process. None of them
starts the platform the way an operator does — nine images, eight schemas, a
Gateway, a broker, a cache, a mailbox — so nothing in CI could answer the
question the milestone asks: does this commit deploy?

The five milestone walks (`scripts/smoke-m1.sh` … `smoke-m5.sh`) are the answer
a developer already trusts. They drive the real Gateway over HTTP and assert
figures, not status codes: onHand 10 exactly once after an inventory restart,
COGS 400, net −254,650 against a hand table. They are also long — the walks log
in as the bootstrap ADMIN four times and wait out the 60-second OTP resend
damper — and they need things CI does not have by default: a cluster, a
`kubectl port-forward` to Mailpit, and two clusters' worth of ledger state (see
decision 4).

M7.2 also asks for the other half of delivery: a `v*` tag should produce tagged
images and a GitHub Release carrying the manifests the release is applied with.

## Decision

1. **A separate workflow, on every pull request.** `deploy-smoke.yml` runs
   beside `ci.yml`, not inside one of its jobs. The fast gates must not wait
   fifty minutes for a cluster, and a red deploy must not be read as a code
   quality regression — the same argument ADR-078 used for the boot smoke.

2. **`npm run k8s:up` is the only bring-up path.** The workflow installs a
   pinned `kind`, then runs the developer's own script: cluster creation,
   metrics-server, Envoy Gateway, cert-manager, the ten image builds, the
   `kind load`, the migration Jobs, the Deployments and the rollout waits.
   Writing those steps a second time in YAML would create a definition that
   drifts from the one every previous milestone verified — M1.11 through M6.7
   are encoded in that script and in `scripts/k8s-apply.sh`'s phase order.

3. **The walks run as scripts, in four numbered steps, in the milestone's
   order.** The job starts a `kubectl port-forward` to Mailpit (the same
   command the smoke headers ask a developer for) and runs **1/4** `smoke-m1`
   and `smoke-m2`, **2/4** `smoke-m3`, **3/4** `smoke-m4`, **4/4** the cluster
   recreation followed by `smoke-m5`. The sequence is still literally
   m1 → m5; only the packaging changed. Nothing is reimplemented in YAML; a
   changed walk changes the same file CI runs.

4. **Two clusters, because m4 and m5 cannot share a factory day.**
   `smoke-m4.sh` sells on `date -u` and `smoke-m5.sh` asserts that day's profit
   and loss (`revenue 1,000`, `net −254,650`) and its cash flow's opening
   balance of zero. `smoke-m5` already opens with the M4 walk, so running the
   standalone `smoke-m4` first would double the day's revenue and make the
   table unreachable — the failure the M5 header documents as "a fresh cluster
   or a new day makes the walk comparable again". Recreating the cluster is
   that fresh cluster; the images are already in the host's Docker, so the
   second `up` skips every build and costs only the node and the
   infrastructure. Running the five walks in a different order would satisfy
   the runtime and break the requirement's "m1 to m5 in sequence".

5. **Failure is diagnosable from the artifact alone.**
   `scripts/collect-cluster-logs.sh` dumps pods, events, descriptions and the
   last 1,000 lines of every container in `bkdash`, `envoy-gateway-system` and
   `cert-manager`, plus the Jobs, the claims and the Gateway objects; the job
   uploads that directory as `kind-logs`. The same script is the developer's
   answer after a red walk on a laptop, so there is one definition of "the
   state a broken walk is read from".

6. **Tag images belong to `release.yml`; branch images stay in `images.yml`.**
   Both already built the same ten images, and `images.yml` triggered on `v*`
   as well as `main`. The release now owns the tag: it pushes the release tag
   and `sha-<short>`, and `images.yml` keeps `sha-<short>` and `main`. One
   owner per ref, so a tag push does not build everything twice, and the tag
   job is the one that knows the digests the release manifests need.

7. **The release attaches the manifests it is applied with.** Two assets:
   `manifests-dev-<tag>.yaml`, the dev overlay with `newTag` set to the
   release, and `manifests-prod-like-<tag>.yaml`, the prod-like overlay with
   its placeholder digests replaced by the published ones and the image names
   pointed at GHCR. The prod-like stage pins digests because a tag is mutable
   (M6.6); the digests only exist after the pushes, which is why the rendering
   is a job that `needs:` the image matrix and reads the digests from
   per-image artifacts.

8. **`bkdash-migrate` is released too.** The eight schema Jobs reference it,
   and `images.yml` never built it (it builds `--target runtime`). A release
   without it hands out a manifest set that cannot create its own schemas, so
   the release matrix builds it with `target: migrate`.

9. **Versions are pinned where the platform already pins them.** Envoy Gateway
   `v1.10.0`, cert-manager `v1.21.3`, metrics-server `v0.9.1` and kind
   `v0.33.0` are workflow `env` values passed into `k8s-up.sh`, so CI runs the
   same versions the runbook documents and never a chart's "current".

10. **A broken walk is recorded, not fatal — until the report.** Steps in a job
    stop at the first failure, so the single loop this workflow started with
    named one broken walk per run: m3 was fixed, the next run found m4, and a
    fifty-minute cycle carried one line of new information. Each walk step now
    carries `continue-on-error: true`, and a final **Report the walks** step
    prints the four outcomes in order, writes the same table to the job summary
    and exits non-zero if any is not `success`. The step that turns the job red
    is the one that names the walks, so a red run reads as a list. `smoke-m1`
    and `smoke-m2` share 1/4 because they touch no common object — an account
    and its OTPs versus an item, a supplier and a purchase invoice — and the
    step runs m2 after a failed m1, failing with one status for the pair. The
    port-forward each walk reads its login codes through is
    `scripts/mailpit-forward.sh`: it opens the forward, waits until Mailpit
    answers, runs the command and closes the forward on every exit path. The
    four steps therefore share one copy of that setup, a step is re-runnable
    alone with the command it printed, and a developer's laptop runs the same
    wrapper instead of a second version of the same six lines.

11. **The evidence is read before the cluster is recreated.** 4/4 deletes the
    node, and with it whatever a failed 1/4–3/4 left in it. The job therefore
    runs `scripts/collect-cluster-logs.sh` twice: before the recreation and
    only when one of the first three steps did not pass (`kind-logs-early`),
    and at the end as `kind-logs`. Without it the artifact would describe the
    second cluster and the failing walk would be unreproducible from it.

## Consequences

- The pull-request gate set grows by one job of about 50 minutes. The fast
  verdict still arrives in six; the merge waits for the deployment.
- Ten images are built per pull request on a 4-core/16 GB runner, sharing one
  builder cache: the `npm ci` and library layers are identical for every
  service, so only the first build pays for them. The builder cache is pruned
  after the load, which is the largest thing on the runner's disk once the
  node holds the images.
- The walks are HTTP against a real Envoy, so a Gateway or TLS regression that
  the manifest render cannot see fails here. They are also the only gate that
  needs real time: four OTP damper waits are 60 seconds each by design, not by
  fault.
- The M4/M5 split means a change that breaks `smoke-m4` fails the job twice
  (once standalone, once inside m5). That is the price of the literal
  sequence and of not weakening the M5 table.
- Because a walk no longer stops the run, a failure early in the sequence can
  make the walks after it fail for its own reasons: a platform that is down
  fails all four. The report distinguishes them only by which steps are red,
  and the guarded pre-recreation artifact keeps the first cluster readable, so
  the price is a wider red run — never a wrong one.
- A full run costs the same work as before (four walks, one recreation, m5),
  plus a short port-forward setup per walk and the report step: seconds against
  a fifty-minute job. The worst case grew, because the later walks now run after
  a failure that used to end the job, and it stays inside the 90-minute
  ceiling.
- Releasing is now two steps, tag then workflow, with no manual image builds:
  `git tag v0.1.0 && git push origin v0.1.0` publishes ten images, ten
  digests and a release with notes and manifests. The tag push is a deliberate
  act — the workflow does not run it.
- `kubectl kustomize` remains the only renderer, including in the release: no
  `kustomize` CLI dependency is added beyond the `kubectl` the runners and the
  runbook already use. The digest rewrite is a twelve-line Node script inside
  the workflow, replayed locally against the real overlay before the workflow
  was trusted.
- A private repository pays 2 CPU / 7 GB per runner; the platform fits, but
  this job is the reason the images stay lean (`--omit=peer` in ADR-036 was
  worth ~270 MiB per image, and the node carries ten of them).
- The release workflow cannot be exercised by a pull request. Its verification
  is a `v*` tag, which is an explicit act, so its first real run is the first
  release.
