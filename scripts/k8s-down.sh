#!/usr/bin/env bash
#
# scripts/k8s-down.sh — remove the local cluster (docs/tasks/m1.md M1.11).
# `npm run k8s:down` is the documented entry point.
#
# Deleting the cluster is the whole teardown: the namespace, the manifests,
# the claims and the images loaded into it all go with the kind node. To
# remove only the workloads but keep the cluster (and its image cache), use
# `kubectl delete -k deploy/k8s/overlays/dev` instead — the README notes it.
set -euo pipefail

CLUSTER_NAME="${KIND_CLUSTER_NAME:-bkdash}"

command -v kind >/dev/null 2>&1 || {
  echo "k8s:down: 'kind' is required but not on PATH" >&2
  exit 1
}

if kind get clusters 2>/dev/null | grep -qx "$CLUSTER_NAME"; then
  echo "== deleting the kind cluster '$CLUSTER_NAME'"
  kind delete cluster --name "$CLUSTER_NAME"
else
  echo "== no kind cluster named '$CLUSTER_NAME' -- nothing to do"
fi
