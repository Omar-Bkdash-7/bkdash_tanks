#!/usr/bin/env bash
#
# scripts/k8s-apply.sh — apply one environment overlay (M6.1).
#
#   npm run k8s:apply -- dev
#   npm run k8s:apply -- prod-like
#
# One overlay per stage is the single source of truth: base + that stage's
# images, labels, patches and (for dev) secrets. Rendering happens ONCE here,
# and the resulting stream is applied in two phases, because kustomize has no
# notion of ordering:
#
#   1. the migration Jobs, after deleting the previous ones — a Job's pod
#      template is immutable and a completed Job would otherwise be skipped
#      forever, so a new migration would never run;
#   2. everything else, only once every Job reports Complete. A Deployment
#      created at the same moment as its Job would boot against a schema that
#      does not exist yet.
#
# `npm run k8s:up` builds and loads the images and then calls this script with
# `dev`, so the ordering guarantee lives in one place.
#
# Idempotent: re-running re-renders, re-runs the migrations and re-applies the
# same objects.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NAMESPACE="bkdash"
JOB_TIMEOUT="${K8S_JOB_TIMEOUT:-600s}"

usage() {
  cat >&2 <<'EOF'
k8s:apply: usage

  npm run k8s:apply -- dev         the local kind stage (needs its secrets)
  npm run k8s:apply -- prod-like   the production shape (no secrets; not for kind)
EOF
}

environment="${1:-}"
case "$environment" in
  dev | prod-like) ;;
  *)
    usage
    exit 2
    ;;
esac

overlay="$ROOT_DIR/deploy/k8s/overlays/$environment"
if [ ! -f "$overlay/kustomization.yaml" ]; then
  echo "k8s:apply: no overlay at deploy/k8s/overlays/$environment" >&2
  exit 1
fi

command -v kubectl >/dev/null 2>&1 || {
  echo "k8s:apply: 'kubectl' is required but not on PATH" >&2
  exit 1
}

# The dev overlay is complete only with its Secrets, and they are generated
# (gitignored). Say how to obtain them instead of failing inside kustomize.
if [ "$environment" = "dev" ] && [ ! -f "$overlay/secrets.yaml" ]; then
  cat >&2 <<'EOF'
k8s:apply: deploy/k8s/overlays/dev/secrets.yaml is missing.

The development credentials are generated, never versioned. Either run

  npm run k8s:up

(which copies the example on its first run), or copy it yourself:

  cp deploy/k8s/overlays/dev/secrets.example.yaml \
     deploy/k8s/overlays/dev/secrets.yaml
EOF
  exit 1
fi

manifest_file="$(mktemp)"
jobs_file="$(mktemp)"
rest_file="$(mktemp)"
trap 'rm -f "$manifest_file" "$jobs_file" "$rest_file"' EXIT

echo "== rendering deploy/k8s/overlays/$environment"
kubectl kustomize "$overlay" >"$manifest_file"

# Split the rendered stream on the document separator. The only interesting
# distinction is `kind: Job`; everything else waits for those. Each output
# document is re-opened with its own `---`: dropping the separators would
# concatenate the objects into one invalid document (and kubectl would reject
# the patch), which is exactly the failure this script had to learn from.
awk -v jobs="$jobs_file" -v rest="$rest_file" '
  function emit() {
    if (doc != "") {
      target = is_job ? jobs : rest
      print "---" > target
      print doc > target
      doc = ""
      is_job = 0
    }
  }
  /^---[[:space:]]*$/ { emit(); next }
  {
    doc = doc $0 "\n"
    if ($0 == "kind: Job") is_job = 1
  }
  END { emit() }
' "$manifest_file"

# A splitter that loses a document is worse than no splitter: assert that the
# two files together still carry exactly the objects the overlay rendered.
rendered_count="$(grep -c '^kind: ' "$manifest_file" || true)"
split_count="$(cat "$jobs_file" "$rest_file" | grep -c '^kind: ' || true)"
if [ "$rendered_count" != "$split_count" ]; then
  echo "k8s:apply: split the overlay into $split_count objects, rendered $rendered_count" >&2
  exit 1
fi

if grep -q '^kind: Job$' "$jobs_file"; then
  echo "== applying the preparation jobs"
  # The pre-rollout Jobs: the schema migrations and the database grants (M6.6)
  # that must be in place before a Deployment can serve.
  kubectl -n "$NAMESPACE" delete job \
    --selector='app.kubernetes.io/component in (migrate,grants)' --ignore-not-found
  kubectl apply -f "$jobs_file"

  echo "== waiting for the preparation jobs (timeout $JOB_TIMEOUT)"
  kubectl -n "$NAMESPACE" wait --for=condition=complete \
    --selector='app.kubernetes.io/component in (migrate,grants)' \
    job --timeout "$JOB_TIMEOUT"
else
  echo "== the overlay renders no migration jobs"
fi

echo "== applying the rest of the overlay"
kubectl apply -f "$rest_file"

echo "== applied deploy/k8s/overlays/$environment"
