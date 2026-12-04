-- P0.8: self-service account deletion writes its own audit row.
ALTER TYPE "AuthEventType" ADD VALUE 'ACCOUNT_DELETED';
