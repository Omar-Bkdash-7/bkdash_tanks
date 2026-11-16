#!/usr/bin/env bash
#
# scripts/k8s-up.sh — bring the platform up on kind: the supporting
# infrastructure (M1.11) and the three services on top of it (M1.12.1).
# `npm run k8s:up` is the documented entry point.
#
# What it does, in order:
#   1. generates deploy/k8s/overlays/dev/secrets.yaml from its example when
#      the file is missing or predates the applications' Secret (the generated
#      copy is gitignored),
#   2. creates the kind cluster from deploy/k8s/kind-config.yaml when it does
#      not exist yet — one node, host 8080 -> node 80,
#   3. applies the infrastructure overlay (namespace, PostgreSQL, Redis,
#      RabbitMQ, Mailpit),
#   4. builds the service images that are missing and loads all four into the
#      node with `kind load docker-image` — nothing is pulled from a registry,
#   5. applies the migration Jobs, waits for them to complete, and only then
#      applies the Deployments, so no service ever boots against a schema that
#      does not exist yet,
#   6. waits for every workload to report its rollout as complete, so the
#      command returning means "Ready", not "submitted",
#   7. prints the addresses a developer needs (port-forwards for the UIs and
#      the gateway).
#
# Idempotent: a second run re-applies both overlays, re-runs the migrations
# and waits again. Data lives in the cluster's claims; `npm run k8s:down`
# deletes the cluster, hence them.
set -euo pipefail

CLUSTER_NAME="${KIND_CLUSTER_NAME:-bkdash}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KIND_CONFIG="$ROOT_DIR/deploy/k8s/kind-config.yaml"
OVERLAY_DIR="$ROOT_DIR/deploy/k8s/overlays/dev"
MIGRATIONS_DIR="$OVERLAY_DIR/migrations"
APPS_DIR="$OVERLAY_DIR/apps"
NAMESPACE="bkdash"
ROLLOUT_TIMEOUT="${K8S_ROLLOUT_TIMEOUT:-600s}"
JOB_TIMEOUT="${K8S_JOB_TIMEOUT:-600s}"
SERVICES=(auth notification gateway)
MIGRATED_SERVICES=(auth notification)

require() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "k8s:up: '$1' is required but not on PATH" >&2
    exit 1
  }
}

require kind
require kubectl
require docker

# --- 1. the development secrets -------------------------------------------
if [ ! -f "$OVERLAY_DIR/secrets.yaml" ]; then
  echo "== generating $OVERLAY_DIR/secrets.yaml from its example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
elif ! grep -q 'name: bkdash-auth' "$OVERLAY_DIR/secrets.yaml"; then
  # M1.11 shipped two Secrets; M1.12.1 adds the applications' one. A copy
  # generated before that would boot auth without a signing key.
  echo "== $OVERLAY_DIR/secrets.yaml predates the applications layer (no bkdash-auth Secret)"
  echo "   regenerating it from the example"
  cp "$OVERLAY_DIR/secrets.example.yaml" "$OVERLAY_DIR/secrets.yaml"
fi

# --- 2. the cluster --------------------------------------------------------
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

# --- 3. the infrastructure -------------------------------------------------
echo "== applying the infrastructure overlay"
kubectl apply -k "$OVERLAY_DIR"

# --- 4. the images ---------------------------------------------------------
for service in "${SERVICES[@]}"; do
  if ! docker image inspect "bkdash/$service:local" >/dev/null 2>&1; then
    echo "== building bkdash/$service:local"
    docker build --build-arg SERVICE="$service" -t "bkdash/$service:local" "$ROOT_DIR"
  fi
done
if ! docker image inspect bkdash/migrate:local >/dev/null 2>&1; then
  echo "== building bkdash/migrate:local"
  docker build --target migrate -t bkdash/migrate:local "$ROOT_DIR"
fi

load_images=()
for service in "${SERVICES[@]}"; do
  load_images+=("bkdash/$service:local")
done
load_images+=("bkdash/migrate:local")
echo "== loading the images into the kind node"
kind load docker-image --name "$CLUSTER_NAME" "${load_images[@]}"

# --- 5. the schemas, before anything serves --------------------------------
echo "== applying the migration jobs"
# A Job's pod template is immutable and a completed Job is simply skipped, so
# every `up` deletes them first and re-runs the migrations.
kubectl -n "$NAMESPACE" delete job "${MIGRATED_SERVICES[@]/#/migrate-}" --ignore-not-found
kubectl apply -k "$MIGRATIONS_DIR"
echo "== waiting for the migration jobs (timeout $JOB_TIMEOUT)"
for service in "${MIGRATED_SERVICES[@]}"; do
  kubectl -n "$NAMESPACE" wait --for=condition=complete "job/migrate-$service" --timeout "$JOB_TIMEOUT"
done

# --- 6. the applications ---------------------------------------------------
echo "== applying the applications overlay"
kubectl apply -k "$APPS_DIR"

echo "== waiting for the workloads (timeout $ROLLOUT_TIMEOUT)"
for workload in statefulset/postgres statefulset/redis statefulset/rabbitmq; do
  kubectl -n "$NAMESPACE" rollout status "$workload" --timeout "$ROLLOUT_TIMEOUT"
done
kubectl -n "$NAMESPACE" rollout status deployment/mailpit --timeout "$ROLLOUT_TIMEOUT"
for service in "${SERVICES[@]}"; do
  kubectl -n "$NAMESPACE" rollout status "deployment/$service" --timeout "$ROLLOUT_TIMEOUT"
done

echo
kubectl -n "$NAMESPACE" get pods
echo
cat <<'EOF'
The platform is Ready: the infrastructure, both migration Jobs and the three
services. The UIs and the gateway are not published by the cluster -- reach
them with a port-forward:

  kubectl -n bkdash port-forward svc/gateway 8081:80     # http://localhost:8081/health/ready
  kubectl -n bkdash port-forward svc/rabbitmq 15673:15672 # http://localhost:15673 (admin)
  kubectl -n bkdash port-forward svc/mailpit 8025:8025    # http://localhost:8025

8081 rather than 8080: the kind node itself holds host port 8080 (mapped to
its 80 for the Gateway API of M1.12.2). 15673 rather than 15672 avoids the
compose broker. PostgreSQL and Redis are in-cluster only; `kubectl -n bkdash
exec` reaches them.
EOF
