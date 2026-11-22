#!/usr/bin/env bash
#
# scripts/k8s-diff.sh — what applying an overlay would change (M6.1).
#
#   npm run k8s:diff -- dev
#   npm run k8s:diff -- prod-like
#
# Read-only: `kubectl diff` renders the overlay and asks the API server what
# would change, without writing anything. Exit codes are kubectl's own, and
# they are the answer rather than a failure:
#
#   0  no difference
#   1  differences found
#   2+ the diff could not be produced (bad overlay, no cluster, …)
#
# So `npm run k8s:diff -- dev` returning 1 is a normal, useful result.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

environment="${1:-}"
case "$environment" in
  dev | prod-like) ;;
  *)
    cat >&2 <<'EOF'
k8s:diff: usage

  npm run k8s:diff -- dev         the local kind stage
  npm run k8s:diff -- prod-like   the production shape
EOF
    exit 2
    ;;
esac

overlay="$ROOT_DIR/deploy/k8s/overlays/$environment"
if [ ! -f "$overlay/kustomization.yaml" ]; then
  echo "k8s:diff: no overlay at deploy/k8s/overlays/$environment" >&2
  exit 1
fi

command -v kubectl >/dev/null 2>&1 || {
  echo "k8s:diff: 'kubectl' is required but not on PATH" >&2
  exit 1
}

echo "== diffing deploy/k8s/overlays/$environment against the cluster"
exec kubectl diff -k "$overlay"
