#!/bin/bash
set -e

# This script initializes the 8 domain-service databases plus the template app
# database for the Bkdash ERP system.
# It runs only once on a fresh PostgreSQL volume (checked via /var/lib/postgresql/.bkdash-initialized marker).

# Marker file to ensure idempotent execution
INIT_MARKER="/var/lib/postgresql/.bkdash-initialized"

if [ -f "$INIT_MARKER" ]; then
    echo "✓ Databases already initialized. Skipping..."
    exit 0
fi

echo "════════════════════════════════════════════════════════════════"
echo "  Initializing Bkdash ERP Databases"
echo "════════════════════════════════════════════════════════════════"

# Array of services (database names without bkdash_ prefix)
SERVICES=(
    "auth"
    "inventory"
    "procurement"
    "production"
    "sales"
    "hr"
    "finance"
    "notification"
    "app"
)

# Function to create database and user
create_database() {
    local service=$1
    local db_name_var="${service^^}_DB_NAME"
    local db_user_var="${service^^}_DB_USER"
    local db_pass_var="${service^^}_DB_PASSWORD"
    
    local db_name="${!db_name_var}"
    local db_user="${!db_user_var}"
    local db_pass="${!db_pass_var}"
    
    if [ -z "$db_name" ] || [ -z "$db_user" ] || [ -z "$db_pass" ]; then
        echo "✗ Error: Missing environment variables for $service"
        echo "  Required: ${db_name_var}, ${db_user_var}, ${db_pass_var}"
        return 1
    fi
    
    echo "→ Creating database and user for $service..."
    
    # Create user
    psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<-EOSQL
        -- Create user if not exists
        -- CREATEDB lets `prisma migrate dev` create its shadow database for
        -- this user (local development only; CD applies migrations via
        -- `migrate deploy`, which needs no shadow database).
        DO \$\$
        BEGIN
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '$db_user') THEN
                CREATE USER $db_user WITH PASSWORD '$db_pass' CREATEDB;
                RAISE NOTICE 'User $db_user created';
            ELSE
                RAISE NOTICE 'User $db_user already exists';
            END IF;
        END
        \$\$;

        -- Create database if not exists
        SELECT 'CREATE DATABASE $db_name OWNER $db_user ENCODING ''UTF8'' LC_COLLATE ''en_US.utf8'' LC_CTYPE ''en_US.utf8'''
        WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$db_name')\gexec

        -- Grant privileges
        GRANT ALL PRIVILEGES ON DATABASE $db_name TO $db_user;
EOSQL
    
    if [ $? -eq 0 ]; then
        echo "  ✓ Database: $db_name"
        echo "  ✓ User: $db_user"
    else
        echo "  ✗ Failed to create $db_name"
        return 1
    fi
}

# Create all databases
for service in "${SERVICES[@]}"; do
    create_database "$service" || exit 1
    echo ""
done

# Create marker file to prevent re-initialization
touch "$INIT_MARKER"
echo "════════════════════════════════════════════════════════════════"
echo "  ✓ All databases initialized successfully!"
echo "════════════════════════════════════════════════════════════════"
echo ""
echo "  Databases created:"
for service in "${SERVICES[@]}"; do
    db_name_var="${service^^}_DB_NAME"
    echo "    - ${!db_name_var}"
done
echo ""
