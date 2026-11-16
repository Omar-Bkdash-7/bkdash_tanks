#!/usr/bin/env bash
#
# scripts/k8s-up.sh — bring the supporting infrastructure up on kind
# (docs/tasks/m1.md M1.11). `npm run k8s:up` is the documented entry point.
#
# What it does, in order:
#   1. generates deploy/k8s/overlays/dev/secrets.yaml from its example when
#      the file is missing (the generated copy is gitignored),
#   2. creates the kind cluster from deploy/k8s/kind-config.yaml when it does
#      not exist yet — one node, host 8080 -> node 80,
#   3. applies the dev overlay with kustomize (namespace, PostgreSQL, Redis,
#      RabbitMQ, Mailpit),
#   4. waits for every workload to report its rollout as complete, so the
#      command returning means "Ready", not "submitted",
#   5. prints the addresses a developer needs (port-forwards for the UIs).
#
# Idempotent: a second run re-applies the overlay and waits again. Data lives
# in the cluster's claims; `npm run k8s:down` deletes the cluster, hence them.
set -euo pipefail

CLUSTER_NAME="${KIND_CLUSTER_NAME:-bkdash}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KIND_CONFIG="$ROOT_DIR/deploy/k8s/kind-config.yaml"
OVERLAY_DIR="$ROOT_DIR/deploy/k8s/overlays/dev"
NAMESPACE="bkdash"
ROLLOUT_TIMEOUT="${K8S_ROLLOUT_TIMEOUT:-600s}"

require() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "k8s:up: '$1' is required but not on PATH" >&2
    exit 1
  }
}

require kind
require kubectl
require docker

if [ ! -f "$OVERLAY_DIR/secrets.yaml" ]; then
  echo "== generating $OVERLAY_DIR/secrets.yaml from its example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
fi

if kind get clusters 2>/dev/null | grep -qx "$CLUSTER_NAME"; then
  echo "== kind cluster '$CLUSTER_NAME' already exists"
else
  # The node publishes host 8080 -> node 80, and the compose `apps` profile
  # publishes 8080 for the gateway. Only one of them can hold the port, so
  # say which container is in the way instead of letting docker report
  # "port is already allocated" from inside kind.
  holders="$(docker ps --filter "publish=8080" --format '{{.Names}}' | grep -v "^${CLUSTER_NAME}-control-plane$" | paste -sd, - || true)"
  if [ -n "$holders" ]; then
    cat >&2 <<EOF
k8s:up: host port 8080 is already published by: $holders

Both the compose applications (M1.10) and this kind node want it. Stop the
compose gateway first, for example:

  docker stop bkdash-gateway        # keep the rest of the compose stack
  docker compose --profile apps down  # or stop the whole apps profile

EOF
    exit 1
  fi
  echo "== creating the kind cluster '$CLUSTER_NAME'"
  kind create cluster --name "$CLUSTER_NAME" --config "$KIND_CONFIG" --wait 120s
fi

echo "== applying the dev overlay"
kubectl apply -k "$OVERLAY_DIR"

echo "== waiting for the workloads (timeout $ROLLOUT_TIMEOUT)"
for workload in statefulset/postgres statefulset/redis statefulset/rabbitmq; do
  kubectl -n "$NAMESPACE" rollout status "$workload" --timeout "$ROLLOUT_TIMEOUT"
done
kubectl -n "$NAMESPACE" rollout status deployment/mailpit --timeout "$ROLLOUT_TIMEOUT"

echo
kubectl -n "$NAMESPACE" get pods
echo
cat <<'EOF'
The infrastructure is Ready. The UIs are not published by the cluster --
reach them with a port-forward:

  kubectl -n bkdash port-forward svc/rabbitmq 15672:15672   # http://localhost:15672
  kubectl -n bkdash port-forward svc/mailpit 8025:8025      # http://localhost:8025

PostgreSQL and Redis are in-cluster only; `kubectl -n bkdash exec` reaches
them. The applications (M1.12.1) will use the service names postgres,
redis, rabbitmq and mailpit as hosts.
EOF
