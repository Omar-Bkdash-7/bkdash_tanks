# ADR-021: The Gateway API on kind — Envoy Gateway, NodePort 80 (M1.12.2)

## Status

Accepted

## Context

M1.12.2 (docs/tasks/m1.md) is the third cluster task and the one that gives
the platform its front door:

> - Install Envoy Gateway with Helm following its official quickstart for
>   the current release.
> - `GatewayClass`, `Gateway`, `HTTPRoute` to the gateway service.
>
> Verify: `curl http://localhost:8080/health/ready` works;
> `scripts/smoke-m1.sh` passes against the same address; deleting one
> gateway pod does not interrupt service (two replicas).
>
> Design: none.

What exists already: the infrastructure layer of M1.11 (PostgreSQL, Redis,
RabbitMQ, Mailpit on kind; `kind-config.yaml` maps host 8080 to the node's
port 80 "so the Gateway API can answer there"), the application layer of
M1.12.1 (three Deployments behind a `gateway` ClusterIP Service; the smoke
walk `scripts/smoke-m1.sh` defaults to `http://localhost:8080`), and a
constraint: kind has no LoadBalancer implementation, so something must
publish the managed Envoy Proxy into the host.

The official quickstart of Envoy Gateway v1.10.0 (the current release at
the time of the task, checked against `api.github.com/repos/envoyproxy/gateway/releases/latest`)
installs with Helm — the chart carries the Gateway API CRDs, the Envoy
Gateway CRDs and the controller — and then applies a GatewayClass, a
Gateway on port 80 and an HTTPRoute.

## Decisions

### 1. Envoy Gateway v1.10.0 by Helm, pinned, installed by `k8s:up`

`scripts/k8s-up.sh` runs the quickstart's install verbatim:

    helm install eg oci://docker.io/envoyproxy/gateway-helm \
      --version v1.10.0 -n envoy-gateway-system --create-namespace

followed by the quickstart's wait for
`deployment/envoy-gateway --for=condition=Available`. The version is the
variable `EG_VERSION` (default `v1.10.0`) — pinned by tag, never `latest`,
and moving it is a deliberate act, not a side effect of re-running: the
script detects the existing release (`helm status`) and skips. The chart
brings both CRD sets, so the manifest tree needs no separate CRD install.
`helm` joins `kind`/`kubectl`/`docker` in the script's requirement check.

### 2. The four resources live in `base/gateway-api/`, named `bkdash`

`GatewayClass`, `Gateway`, `EnvoyProxy` and `HTTPRoute` are one stage-neutral
kustomization that the dev overlay already applies. Everything is named
`bkdash` in namespace `bkdash` — the quickstart's `eg` names are its example
app's, but its `controllerName`
`gateway.envoyproxy.io/gatewayclass-controller` is the verbatim contract.
The HTTPRoute forwards everything (`PathPrefix /`) to the `gateway`
Service of M1.12.1, port 80 — no host restriction, no per-route matching:
the gateway app is the single backend of this development platform, and
its routes (`/v1/auth/*`, `/docs`, the health probes) are the gateway's own
business, the same rule the compose stack applies when it publishes the
whole container port.

### 3. NodePort 80, not MetalLB — through Envoy Gateway's own `EnvoyProxy` CRD

The obvious imperative answer to "kind has no LoadBalancer" is to add
MetalLB or `kubectl patch svc … type=NodePort` after each `up`. Both are
more moving parts (a second controller to install, or state the script
must recreate on every run). Instead the managed Envoy Service is patched
declaratively with Envoy Gateway's official customization mechanism —
`EnvoyProxy.spec.provider.kubernetes.envoyService.patch` with
`type: StrategicMerge` setting `spec.type: NodePort` and `nodePort: 80` on
the port-80 entry — attached per Gateway through
`Gateway.infrastructure.parametersRef`, which the docs show as the
encouraged pattern for a single Gateway (the GatewayClass-level
`parametersRef` is discouraged for per-Gateway differences). The Service
port merge key is `port`; the generated http port is 80 (the quickstart's
listener), so the patch touches exactly that port. No `kubectl patch`
anywhere: `kubectl apply -k` is the only verb.

### 4. NodePort 80 requires widening the apiserver's NodePort range

kubeadm's default `service-node-port-range` is 30000-32767; nodePort 80 is
outside it. `kind-config.yaml` adds a `kubeadmConfigPatches` entry setting
`service-node-port-range: "80-32767"`. **kubeadm v1beta4 (the API of the
v1.37 node image) expresses `extraArgs` as name/value pairs, not a map** —
the first attempt used the v1beta3 map form, kind accepted the patch
silently, and the managed Envoy Service was then rejected by the apiserver
(`provided port is not in the valid range. The range of valid ports is
30000-32767`), leaving the Gateway un-Programmed; the corrected
name/value form, verified against the apiserver's actual command line
(`--service-node-port-range=80-32767`), is what stands. The flag is read
once at cluster creation, so the M1.11 cluster had to be recreated for
M1.12.2 — an intended consequence for a disposable development cluster:
`k8s:down` deletes the claims on purpose and `k8s:up` re-provisions
everything (secrets, images, migrations, deployments). The 30000+ high
ports remain available to anything else that wants them.

### 5. Two gateway replicas in the dev overlay

The verify item deletes a gateway pod while the service must keep
answering, so `overlays/dev/apps/gateway-replicas.yaml` patches the
gateway Deployment to `replicas: 2` — an environment-specific decision,
hence the overlay, not the base (auth and notification stay at one
replica). The rolling update strategy is the default; the second replica
is what makes "delete one pod" survivable, and Envoy load-balances across
both through the HTTPRoute.

### 6. `k8s:up` grows two waits for the Gateway API

After the application rollouts, the script waits for the managed Envoy
deployment (found by the controller's own selector
`gateway.envoyproxy.io/owning-gateway-name=bkdash`, wherever it lives) and
then for `kubectl wait --for=condition=programmed gateway/bkdash` — the
Gateway API's own "the data plane is ready" condition. The command's exit
code still means Ready, not submitted, now for the whole HTTP path.

## Consequences

- `curl http://localhost:8080/health/ready` traverses: the kind node's
  published 8080 → the node's port 80 → the Envoy Service's NodePort 80 →
  Envoy → the HTTPRoute → the `gateway` Service → one of two replicas.
  The same address serves `scripts/smoke-m1.sh` unchanged (its default
  `GATEWAY_URL` was always 8080; only Mailpit needs a port-forward).
- The one-time cluster recreation is behind us in this repository's
  history; a fresh laptop never sees it — `k8s:up` creates the cluster
  with the widened range from the start.
- `kubectl -n bkdash port-forward svc/gateway 8081:80` remains the
  bypass-Envoy diagnostic (the node owns 8080 now; 8081 is free).
- Envoy Gateway's controller reconciles the Gateway's resources: editing
  the EnvoyProxy patch or the HTTPRoute and re-running `k8s:up` (or
  `kubectl apply -k`) updates the data plane without recreation.
- Known trade-offs: the kind node publishes one HTTP port only — TLS and
  additional listeners are later milestones (M6); and Envoy Gateway's
  control plane adds two pods (`envoy-gateway`, the managed `envoy-bkdash-*`)
  to the node's memory budget.
