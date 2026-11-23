#!/bin/sh
# restore (M6.5) — restore one database from the newest dump on the backup
# volume into a FRESH database. It never touches the source database: the
# target is dropped (if it exists) and created from scratch, owned by the
# service role the bootstrap script created.
#
# The dump keeps its original owner and grants (`pg_restore` without
# --no-owner), so the restored schema is the one the service expects: objects
# owned by <source>_user, not by whoever ran the restore.
#
# Environment:
#   POSTGRES_PASSWORD  the superuser password (bkdash-db)
#   SOURCE             the database to restore, e.g. bkdash_sales
#   INTO               the fresh database to create, e.g. bkdash_sales_restore_1
#   DUMP               optional absolute path; default: newest SOURCE dump
set -eu

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD is required}"
: "${SOURCE:?SOURCE is required}"
: "${INTO:?INTO is required}"
PGHOST="${PGHOST:-postgres}"
BACKUP_DIR="${BACKUP_DIR:-/backups}"

case "$SOURCE" in
  *[!a-z0-9_]*) echo "SOURCE must be lower-case letters, digits and _: $SOURCE" >&2; exit 64 ;;
esac
case "$INTO" in
  *[!a-z0-9_]*) echo "INTO must be lower-case letters, digits and _: $INTO" >&2; exit 64 ;;
esac
if [ "$INTO" = "$SOURCE" ]; then
  echo "refusing to restore over the source database $SOURCE" >&2
  exit 64
fi

dump="${DUMP:-}"
if [ -z "$dump" ]; then
  dump=$(ls -1t "$BACKUP_DIR/${SOURCE}_"*.dump 2>/dev/null | head -1 || true)
fi
if [ -z "$dump" ] || [ ! -f "$dump" ]; then
  echo "no dump for $SOURCE on $BACKUP_DIR" >&2
  exit 1
fi

export PGPASSWORD="$POSTGRES_PASSWORD"
role="${SOURCE}_user"

psql -h "$PGHOST" -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$INTO\""
psql -h "$PGHOST" -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE \"$INTO\" OWNER \"$role\""
# The restored copy gets the same isolation as the databases it came from
# (M6.6): CONNECT for the owning role only.
psql -h "$PGHOST" -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "REVOKE CONNECT ON DATABASE \"$INTO\" FROM PUBLIC"
psql -h "$PGHOST" -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "GRANT CONNECT ON DATABASE \"$INTO\" TO \"$role\""

pg_restore -h "$PGHOST" -U postgres -d "$INTO" "$dump"

echo "restored $SOURCE from $(basename "$dump") into $INTO"
