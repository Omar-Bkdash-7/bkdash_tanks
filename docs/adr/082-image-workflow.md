# ADR-082: Building and publishing the service images to GHCR (M1.13)

## Status

Accepted

## Context

M1.13 (docs/tasks/m1.md) closes the build story that started in M0.10.1 and
M1.10:

> - A workflow `images.yml` with a service matrix building with Buildx and
>   the GHA cache and pushing `ghcr.io/<owner>/bkdash-<service>` tagged
>   `sha-<short>`, `main` and the release tag, on merge to `main` and on tags,
>   with minimal permissions (`packages: write`).
>
> Verify: after merging, three images appear in GHCR; pulling and running one
> locally works.
>
> Design: none.

What exists already: one Dockerfile for every service with a `SERVICE` build
argument and the image contract of ADR-007 (non-root `appuser`, `node main.js`,
`/health/live` by node's own fetch); the pull-request gate of ADR-008
(`ci.yml`, `ubuntu-latest`, Node 24 from `.nvmrc`, `permissions: contents:
read`); and locally built `bkdash/<service>:local` images used by compose
(M1.10) and by kind (M1.12.1).

## Decisions

### 1. One matrix entry per service, one shared cache scope

The three images differ only by the `SERVICE` build argument, so the matrix
carries no per-service logic — a new service joins by adding one word to the
list. What the matrix *does* need is a cache strategy: `build-base` (the full
`npm ci`, `prisma:generate` and the compiled `@bkdash/*` libraries) is
byte-identical for all three services and dominates the build time.

Therefore `cache-from`/`cache-to` use a single scope, `bkdash-images`, with
`mode=max` so the intermediate stages are cached too. The first matrix leg
warms it and the other two hit it. Per-service scopes would have been the
textbook choice for independent images, but here they would pay the `npm ci`
cost three times — the opposite of the goal.

### 2. Buildx with the `docker-container` driver, native `linux/amd64`

Cache import/export needs a Buildx builder, not the legacy builder. The
default `docker-container` driver provides it. Only `linux/amd64` is built,
natively: this project's runners and laptops are amd64, so a second platform
would mean QEMU emulation — several times the build time for a consumer that
does not exist. Adding `linux/arm64` later is one line plus an emulator step.

### 3. Tags: `sha-<short>` always, `main` on the branch, the tag on a tag

`docker/metadata-action` derives all three from the ref:

- `type=sha,prefix=sha-,format=short` — the commit, the tag a deployment
  pins to (`sha-1a2b3c4`), always present;
- `type=raw,value=main,enable={{is_default_branch}}` — the moving tip, only
  on `main`, so a tag push cannot move `main`;
- `type=ref,event=tag` — the release tag itself.

A tag push therefore produces `sha-…` and the tag, never `main`.

### 4. The image path is normalised to lowercase, once

GHCR rejects uppercase repository paths, while `github.repository_owner`
preserves the account's casing (`Omar-Bkdash-7`). A dedicated step lowercases
it with `${OWNER,,}` into `steps.image.outputs.name`, and every later
reference (`metadata-action`, the summary) uses that single output — one place
to be wrong instead of three.

### 5. `provenance: false`

Buildx attaches provenance attestations by default when pushing, which adds
an `unknown/unknown` entry to the image index. Compose and `kind load` then
print warnings about an unsupported platform, and the attestation buys nothing
that the `sha-<short>` tag does not already say for this project. It can be
re-enabled per environment later; SBOM generation is deliberately out of
scope for a development build.

### 6. Least privilege, and a publish that is never cancelled

- Workflow level: `contents: read`. Job level: `contents: read` +
  `packages: write` — the one extra permission the task names, scoped to the
  job that needs it.
- The only credential is the automatic `GITHUB_TOKEN`; no PAT, no Docker Hub
  account, nothing to rotate.
- `concurrency` is keyed per ref with `cancel-in-progress: false`: aborting a
  run halfway through a layer push is how half-published tags happen. A
  superseded build waits its turn instead.
- `fail-fast: false` on the matrix: a broken `notification` build must not
  cancel a healthy `auth` publish, and the check set should show all three
  outcomes.

### 7. Trigger surface: `main` and `v*` tags, nothing else

The task says "on merge to `main` and on tags". Pull requests keep their
existing gate (`ci.yml`) and do not build images: building the three images on
every PR would spend the cache budget and runner minutes on artefacts nobody
pulls. `workflow_dispatch` is deliberately absent as well — a publish has a
trigger already, and a manual button invites untagged images.

### 8. Scope: the three services, not the `migrate` stage

The verify item asks for three images. `bkdash/migrate` is a local-stage
image (compose M1.10, kind M1.12.1) whose build tree would triple the cache
footprint; when a cluster needs it from a registry, publishing it is one more
matrix entry plus a `target: migrate` per-service adjustment — a deliberate
later step, recorded here so it is a decision and not an oversight.

## Consequences

- A merge to `main` publishes `ghcr.io/<owner>/bkdash-{auth,notification,
  gateway}:sha-<short>` and `:main`; a `v*` tag publishes `:sha-<short>` and
  `:<tag>`.
- The first run after a dependency change is a cold `npm ci` (~) and the
  matrix legs after it are mostly cache hits; runs between dependency changes
  re-use the `build-base` layers.
- The packages are created by the workflow itself on first push, owned by the
  repository, and visible under the repository's Packages with the OCI
  `source` label that `metadata-action` writes.
- Known trade-offs: a shared cache scope means the three legs contend for one
  cache entry (last writer wins for the exported index), which is fine at this
  size; `main` is a moving tag by design, so anything that must not drift
  pins `sha-<short>` or the release tag.

## References

- `docs/tasks/m1.md` (M1.13), `docs/tasks/m1.13-verification.md`
- ADR-007 (image contract), ADR-008 (the PR gate), `Dockerfile`,
  `.github/workflows/ci.yml`, `.dockerignore`

---

**Date**: 2026-11-16
