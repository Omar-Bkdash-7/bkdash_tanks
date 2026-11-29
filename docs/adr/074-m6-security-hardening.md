# ADR 074 — Network isolation, strict pods and database grants

- Status: accepted
- Date: 2026-11-23
- Milestone: M6.6 (docs/tasks/m6.md)

## Context

Until this milestone every pod in `bkdash` could reach every other pod: any
compromised or misconfigured container could call a service's HTTP port, the
broker's management API, SMTP, or the internet. Four of the nine Deployments
(production, sales, hr, finance) had no `securityContext` at all — no
non-root rule, no dropped capabilities — and none of them ran under a
service account of their own. The prod-like stage pinned images by tag.

And the database boundary was real only by convention: PostgreSQL grants
`CONNECT` on a new database to `PUBLIC`, so the hr role could open a session on
`bkdash_sales` (this was found by the M6.6 check, not assumed).

## Decision

1. **Default deny, then a list of paths.** `base/network-policies.yaml` starts
   with `default-deny` on every pod, both directions, and adds only what is
   used: DNS; the Envoy proxy → `gateway`; `gateway` → services on 3000;
   namespace pods → PostgreSQL 5432, Redis 6379 and the broker's 5672; SMTP for
   notification and the summary Job; the RabbitMQ management port 15672 for the
   backup pods alone. Nothing reaches the internet.

   The kind CNI (kindnetd `v20260820`) enforces these policies — verified by
   probing from an hr pod rather than by reading a feature list — so no Calico
   or Cilium install was needed.

2. **NetworkPolicy stops at the port, so database isolation moves to grants.**
   One PostgreSQL pod and one port cannot express "this service's database".
   The answer is PostgreSQL's own boundary: `db-connect-grants`, a pre-rollout
   Job, revokes `CONNECT` from `PUBLIC` and grants it to `<database>_user` on
   every apply. The bootstrap script does the same for a fresh cluster, and the
   restore script for a restored copy, so no path creates a database that is
   open to `PUBLIC`.

3. **Strict pod security for all nine services**, identical to the five that
   already had it: non-root at 10001 with `RuntimeDefault` seccomp, no
   privilege escalation, all capabilities dropped, and a read-only root
   filesystem with an `emptyDir` at `/tmp`. production, sales, hr and finance
   gained what the other five already had.

4. **A ServiceAccount per service, with no token mounted.** No service calls
   the API server, so the default token was an unused credential. Each account
   sets `automountServiceAccountToken: false`, and the `default` account is
   re-declared the same way for the Jobs and the infrastructure pods.

5. **Prod-like pins images by digest.** A tag is mutable; a digest is the
   artifact that was tested. The repository holds a placeholder digest because
   the real ones exist only after the release workflow builds and pushes the
   images; the deployment step replaces it with
   `kustomize edit set image bkdash/<svc>=bkdash/<svc>@sha256:<published>`.
   The dev overlay keeps `:local` tags on purpose: its images are built on the
   laptop and never published.

6. **The broker's management port is a control surface.** Only the definitions
   export (M6.5) may reach 15672; the applications speak 5672. Operators still
   use `kubectl port-forward` for the UI, which goes through the kubelet rather
   than pod-to-pod.

## Consequences

- A new outbound call (a new service, a new port) now fails loudly as a
  timeout until a rule is added. That is the point: the list of allowed paths
  is a reviewable document, not a property of the flat network.
- The grants Job runs before the Deployments on every apply, so a database
  created by a later migration or restore is restricted without anyone
  remembering. The cost is one short Job per apply.
- The policies are namespace-local: `envoy-gateway-system` is named
  explicitly, and a second data-plane namespace would need its own rule.
- `kubectl exec` into a pod and reaching the internet is now denied. Scripts
  that needed it would have to target an allowed path.
- The digest placeholder means the prod-like render is intentionally not
  runnable as-is; it is validated, not applied, and the release pipeline is
  what makes it pullable.
