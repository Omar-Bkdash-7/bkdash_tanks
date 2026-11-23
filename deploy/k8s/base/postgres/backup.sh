#!/bin/sh
# postgres backup (M6.5) — runs inside the postgres image, mounted with the
# backup PVC at $BACKUP_DIR and this file at /scripts/backup.sh.
#
# One custom-format dump per database, named <database>_<UTC date>.dump. A dump
# is written to a .partial file and renamed only when pg_dump exits 0, so a
# crash mid-dump can never leave a truncated file that looks like a backup.
#
# Retention is per database and by count, not by date: the newest $BACKUP_KEEP
# files stay. That is the 7 daily copies M6.5 asks for, and it still holds if a
# day is missed (six files then span six days, not a silent gap).
#
# A failed database does not stop the others: every dump is attempted, the
# failures are named on stderr, and the Job exits 1 at the end so the failure is
# visible in `kubectl get jobs` instead of only in the log.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
BACKUP_KEEP="${BACKUP_KEEP:-7}"
PGHOST="${PGHOST:-postgres}"
BACKUP_DATABASES="${BACKUP_DATABASES:-bkdash_auth bkdash_notification bkdash_inventory bkdash_procurement bkdash_production bkdash_sales bkdash_hr bkdash_finance}"

if [ ! -d "$BACKUP_DIR" ]; then
  echo "backup directory $BACKUP_DIR is not mounted" >&2
  exit 1
fi

# `--prune-only` runs the retention half against whatever is in $BACKUP_DIR.
# It exists so the keep-7 rule can be exercised without a database (and so a
# stage that lost its volume can still be trimmed).
prune() {
  for database in $BACKUP_DATABASES; do
    kept=0
    for file in $(ls -1t "$BACKUP_DIR/${database}_"*.dump 2>/dev/null); do
      kept=$((kept + 1))
      if [ "$kept" -gt "$BACKUP_KEEP" ]; then
        rm -f "$file"
        echo "pruned $(basename "$file")"
      fi
    done
  done
}

if [ "${1:-}" = "--prune-only" ]; then
  prune
  exit 0
fi

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"
export PGPASSWORD="$POSTGRES_PASSWORD"

stamp="$(date -u +%Y-%m-%d)"
failed=""

for database in $BACKUP_DATABASES; do
  target="$BACKUP_DIR/${database}_${stamp}.dump"
  partial="$target.partial"
  if pg_dump -h "$PGHOST" -U postgres --format=custom --file "$partial" "$database"; then
    mv "$partial" "$target"
    size=$(wc -c < "$target")
    echo "dumped $database -> $(basename "$target") ${size} bytes"
  else
    rm -f "$partial"
    echo "FAILED $database" >&2
    failed="$failed $database"
  fi
done

prune

echo "backups in $BACKUP_DIR:"
ls -lh "$BACKUP_DIR"/*.dump 2>/dev/null || true

if [ -n "$failed" ]; then
  echo "failed databases:$failed" >&2
  exit 1
fi
