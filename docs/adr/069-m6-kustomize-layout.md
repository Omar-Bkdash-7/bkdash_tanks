# 069 — One base and two stage overlays

Status: accepted (M6.1)

## Context

By M5.10 the Kubernetes tree had grown by accretion. Three entry points existed
under `deploy/k8s/overlays/dev` — the root (infrastructure plus secrets), `apps`
(the nine Deployments) and `migrations` (the eight schema Jobs) — and the root
`base/kustomization.yaml` listed only the infrastructure and the Gateway API.
The services appeared in `base/<service>/` as folders but not in the base
itself; the overlay reached into them directly. `scripts/k8s-up.sh` applied the
three overlays in order and waited between them, so the ordering rule lived in a
shell script while the manifest tree pretended the split was about environment.

Three costs followed.

- There was no way to render "the dev environment" as one thing. `kubectl
  kustomize deploy/k8s/overlays/dev` produced infrastructure and secrets only;
  the applications existed in a different overlay. Any validation, diff or CI
  check would have had to know the three-step dance.
- Image tags were pinned twice: each service's base kustomization carried
  `newTag: latest`, and the dev apps overlay overrode it with `local`. A base
  that names a stage tag is not stage-neutral, and `latest` is exactly what the
  project's steering forbids.
- There was no production shape at all. Nothing showed which parts of the
  manifests were laptop-specific and which were the platform.

M6.1 asks for `base/` with one folder per service, `overlays/dev` and
`overlays/prod-like` (more replicas, higher limits, no secrets), `labels`,
`images` and `configMapGenerator`, the scripts `k8s:apply -- <stage>` and
`k8s:diff`, and a CI check with `kubectl kustomize` and `kubeconform`.

## Decision

1. **`base/` is the whole platform.** One folder per piece — the four
   infrastructure services, `gateway-api/`, `migrations/` and one folder per
   application service — all listed by `base/kustomization.yaml`. The base sets
   the namespace once, carries the common `app.kubernetes.io/part-of` label
   through a `labels` transformer with `includeSelectors: false`, and contains
   no image tag, no replica tuning beyond one, no resource budget beyond the
   modest request, and no credential.

2. **A stage is an overlay with three kinds of statement.** `overlays/dev` adds
   `images: local`, the stage label, two gateway replicas and its generated
   `secrets.yaml`; `overlays/prod-like` adds release tags, two replicas per
   service (three for the gateway), higher requests and limits, the stage label
   — and deliberately no Secret. Rendering either one is a single
   `kubectl kustomize` call, which is what CI and `k8s:diff` use.

3. **Ordering moves into `scripts/k8s-apply.sh`, because kustomize has none.**
   The script renders the overlay once, splits the stream on `kind: Job`,
   deletes the previous Jobs, applies and waits for the new ones, then applies
   everything else. `k8s:up` calls it with `dev` after building and loading the
   images. The split asserts that the two halves still contain every object the
   overlay rendered; the first version silently dropped the `---` separators
   and merged every document into one invalid patch, which the cluster rejected
   and the assertion now prevents.

4. **Images are built before manifests are applied.** With a single overlay the
   apply now creates the Deployments in the same step as everything else, so
   `k8s:up` builds and loads the `:local` images first; a pod created earlier
   would sit in `ImagePullBackOff` until its backoff timer expired.

5. **The bootstrap script is a `configMapGenerator` source.** PostgreSQL's
   eight-database script moves from an inline YAML block to
   `base/postgres/init-databases.sh`, generated with
   `disableNameSuffixHash: true`. A hash suffix would change the StatefulSet's
   volume reference on every edit and roll PostgreSQL for a script that only
   runs on the first boot of an empty data directory.

6. **CI renders both stages and validates them.** A `manifests` job copies the
   dev secrets example (the real file is gitignored), renders dev and
   prod-like, rejects a Secret in prod-like, and runs `kubeconform -strict
   -ignore-missing-schemas` over both. The Gateway API and Envoy Gateway CRDs
   have no schema in kubeconform's catalogue; every object this repository owns
   is validated strictly.

## Consequences

- `kubectl kustomize deploy/k8s/overlays/<stage>` is the environment, and
  `npm run k8s:diff -- dev` is meaningful: it diffs exactly what `k8s:apply`
  would write. On the running cluster it returned 0 after the apply.
- Moving a stage's image is `kustomize edit set image` in that overlay; the
  base and the other stage do not change. Verified by changing the prod-like
  tag and re-hashing the dev render (identical).
- `k8s:apply` re-runs the migrations on every invocation, the same idempotent
  behavior `k8s:up` had. It is a stage tool, not a release tool: a real CD
  pipeline would apply Jobs once per release.
- `prod-like` is rendered and validated, never applied to kind: it names tags
  (`1.0.0`) the local node does not have, and its Secrets come from a stage
  secret store. Applying it is a deliberate act, not a side effect of `k8s:up`.
- The base no longer pins `latest` anywhere; the steering note says the same,
  and a new service generated by `gen:service` gets a base without tags plus a
  reminder to add itself to both overlays' image lists.
- The stage label (`bkdash.io/stage`) is metadata only; it does not enter a
  selector, so adding it cannot orphan a running pod set.
- A first apply of the new tree rolled every Deployment once, because the label
  transformer adds the stage label to the pod template. That is a one-time
  effect of the reorganization, not a recurring cost.
