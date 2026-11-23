#!/usr/bin/env bash
# scripts/ops/restore-database.sh — restore a backup into a fresh database
# (M6.5), from the host.
#
# The dump lives on the `postgres-backup` PVC, so the restore has to run in the
# cluster: this script starts one short-lived pod that mounts the volume and
# runs `restore.sh` from the postgres ConfigMap, waits for it, prints its log and
# removes it — unless --keep is given, which leaves the pod behind for a
# `kubectl exec` if the restore needs a closer look.
#
# The source database is never touched: the target defaults to
# <source>_restore_<UTC timestamp> and the script refuses a target equal to the
# source.
#
#   scripts/ops/restore-database.sh bkdash_sales
#   scripts/ops/restore-database.sh bkdash_sales --into bkdash_sales_drill --keep
#   scripts/ops/restore-database.sh bkdash_sales --dump /backups/bkdash_sales_2026-11-22.dump
#
# Exit: 0 restored, 1 the pod failed, 64 bad usage.
set -euo pipefail

namespace="${BACKUP_NAMESPACE:-bkdash}"
image="${BACKUP_IMAGE:-docker.io/library/postgres:18-alpine}"

usage() {
  sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'
}

if [ "$#" -lt 1 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
  usage
  exit 64
fi

source_db="$1"
shift

dump=""
into=""
keep=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dump)
      [ "$#" -ge 2 ] || { echo "--dump needs a path" >&2; exit 64; }
      dump="$2"
      shift 2
      ;;
    --into)
      [ "$#" -ge 2 ] || { echo "--into needs a database name" >&2; exit 64; }
      into="$2"
      shift 2
      ;;
    --keep)
      keep=1
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 64
      ;;
  esac
done

case "$source_db" in
  *[!a-z0-9_]*) echo "database must be lower-case letters, digits and _: $source_db" >&2; exit 64 ;;
esac

into="${into:-${source_db}_restore_$(date -u +%Y%m%d%H%M%S)}"
if [ "$into" = "$source_db" ]; then
  echo "refusing to restore over the source database $source_db" >&2
  exit 64
fi

suffix="$(date -u +%s)"
pod="restore-$(printf '%s' "$into" | tr '_' '-')-$suffix"
pod="$(printf '%s' "$pod" | cut -c1-63)"

echo "restoring ${dump:-newest $source_db dump} into $into (pod $pod)"

kubectl -n "$namespace" apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $pod
  labels:
    app.kubernetes.io/name: restore
    app.kubernetes.io/component: backup
    app.kubernetes.io/part-of: bkdash
spec:
  restartPolicy: Never
  securityContext:
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: restore
      image: $image
      imagePullPolicy: IfNotPresent
      command:
        - /bin/sh
        - /scripts/restore.sh
      env:
        - name: POSTGRES_PASSWORD
          valueFrom:
            secretKeyRef:
              name: bkdash-db
              key: POSTGRES_ROOT_PASSWORD
        - name: PGHOST
          value: postgres
        - name: SOURCE
          value: "$source_db"
        - name: INTO
          value: "$into"
        - name: DUMP
          value: "$dump"
      volumeMounts:
        - name: scripts
          mountPath: /scripts
          readOnly: true
        - name: backups
          mountPath: /backups
          readOnly: true
      resources:
        requests: { cpu: 50m, memory: 128Mi }
        limits: { memory: 512Mi }
      securityContext:
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
  volumes:
    - name: scripts
      configMap:
        name: postgres-backup
        defaultMode: 0555
    - name: backups
      persistentVolumeClaim:
        claimName: postgres-backup
        readOnly: true
YAML

status=0
if ! kubectl -n "$namespace" wait --for=jsonpath='{.status.phase}'=Succeeded "pod/$pod" --timeout=900s; then
  status=1
fi
kubectl -n "$namespace" logs "pod/$pod" || true

if [ "$keep" -eq 0 ]; then
  kubectl -n "$namespace" delete pod "$pod" --wait=false >/dev/null || true
else
  echo "kept pod/$pod (target database: $into)"
fi

if [ "$status" -ne 0 ]; then
  echo "restore failed; the pod log is above" >&2
  exit 1
fi
