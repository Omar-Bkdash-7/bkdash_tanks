#!/bin/bash
# The bootstrap script the official image runs once, on the first boot of an
# empty data directory (M1.11).
#
# Same rule as the compose stack's init-postgres.sh: one database and one
# owning role per domain service, with CREATEDB so `prisma migrate dev` can
# create its shadow database locally. The list is the eight services of
# docs/design/01-summary.md; the template app's database of M0.6 is a compose
# convenience and is not created here.
#
# It reads the `<SERVICE>_DB_NAME` / `_USER` / `_PASSWORD` variables the
# `bkdash-db` Secret injects, so no credential appears in this file.
#
# Since M6.1 this file is the source of a generated ConfigMap
# (base/postgres/kustomization.yaml) instead of an inline YAML block: the
# script has one copy, and the overlay tree keeps the name `postgres-init`
# stable so an edit never rolls PostgreSQL for a first-boot-only script.
set -e

SERVICES=(
    "auth"
    "inventory"
    "procurement"
    "production"
    "sales"
    "hr"
    "finance"
    "notification"
)

create_database() {
    local service=$1
    local db_name_var="${service^^}_DB_NAME"
    local db_user_var="${service^^}_DB_USER"
    local db_pass_var="${service^^}_DB_PASSWORD"

    local db_name="${!db_name_var}"
    local db_user="${!db_user_var}"
    local db_pass="${!db_pass_var}"

    if [ -z "$db_name" ] || [ -z "$db_user" ] || [ -z "$db_pass" ]; then
        echo "Missing ${db_name_var} / ${db_user_var} / ${db_pass_var}"
        exit 1
    fi

    echo "-> database $db_name, owner $db_user"
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<-EOSQL
        DO \$\$
        BEGIN
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '$db_user') THEN
                CREATE USER $db_user WITH PASSWORD '$db_pass' CREATEDB;
            END IF;
        END
        \$\$;

        SELECT 'CREATE DATABASE $db_name OWNER $db_user ENCODING ''UTF8'' LC_COLLATE ''en_US.utf8'' LC_CTYPE ''en_US.utf8'''
        WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$db_name')\gexec

        GRANT ALL PRIVILEGES ON DATABASE $db_name TO $db_user;

        -- M6.6: PostgreSQL grants CONNECT to PUBLIC by default, so a role of
        -- one service could open a session on another service's database.
        -- The owner keeps CONNECT; everyone else needs an explicit grant.
        REVOKE CONNECT ON DATABASE $db_name FROM PUBLIC;
        GRANT CONNECT ON DATABASE $db_name TO $db_user;
EOSQL
}

for service in "${SERVICES[@]}"; do
    create_database "$service"
done

echo "bkdash: the eight domain databases are in place"
