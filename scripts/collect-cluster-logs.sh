#!/usr/bin/env bash
#
# scripts/collect-cluster-logs.sh — the states a red deploy test is read from.
#
#   scripts/collect-cluster-logs.sh /tmp/k8s-logs
#
# Pods, events, descriptions and the last 1,000 lines of every container in the
# three namespaces the platform and its two controllers live in, plus the Jobs,
# the claims and the Gateway objects. The same dump serves a developer whose
# walk just failed and the CI job that uploads it as an artifact (M7.2).
#
# Every command ends in `|| true`: the object that is missing is often the one
# that broke, so the dump must never fail on it and stop the rest.
set -euo pipefail

DESTINATION="${1:-/tmp/k8s-logs}"
PLATFORM_NAMESPACE="${BKDASH_NAMESPACE:-bkdash}"

mkdir -p "$DESTINATION"

for namespace in "$PLATFORM_NAMESPACE" envoy-gateway-system cert-manager; do
  kubectl -n "$namespace" get pods -o wide \
    >"$DESTINATION/$namespace-pods.txt" 2>&1 || true
  kubectl -n "$namespace" get events --sort-by=.lastTimestamp \
    >"$DESTINATION/$namespace-events.txt" 2>&1 || true
  kubectl -n "$namespace" describe pods \
    >"$DESTINATION/$namespace-describe.txt" 2>&1 || true
  while read -r pod; do
    kubectl -n "$namespace" logs "$pod" \
      --all-containers --tail=1000 --prefix \
      >"$DESTINATION/$namespace-${pod#pod/}.log" 2>&1 || true
  done < <(kubectl -n "$namespace" get pods -o name 2>/dev/null || true)
done

kubectl -n "$PLATFORM_NAMESPACE" get jobs >"$DESTINATION/jobs.txt" 2>&1 || true
kubectl -n "$PLATFORM_NAMESPACE" get pvc >"$DESTINATION/pvc.txt" 2>&1 || true
kubectl get gateway,httproute -A >"$DESTINATION/gateway.txt" 2>&1 || true

printf 'wrote %s\n' "$DESTINATION"
