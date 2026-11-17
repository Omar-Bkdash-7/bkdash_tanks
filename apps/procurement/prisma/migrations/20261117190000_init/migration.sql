-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'DELETE');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- CreateEnum
CREATE TYPE "PurchaseStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('UNPAID', 'PARTIAL', 'PAID');

-- CreateEnum
CREATE TYPE "PaymentDocStatus" AS ENUM ('CONFIRMED', 'VOIDED');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CASH', 'BANK_TRANSFER', 'OTHER');

-- CreateEnum
CREATE TYPE "PartyEntryType" AS ENUM ('OPENING_BALANCE', 'INVOICE', 'INVOICE_CANCEL', 'PAYMENT', 'PAYMENT_VOID', 'ADJUSTMENT');

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "aggregate_type" VARCHAR(40) NOT NULL,
    "aggregate_id" UUID NOT NULL,
    "type" VARCHAR(120) NOT NULL,
    "version" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "headers" JSONB NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6),
    "last_error" TEXT,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processed_messages" (
    "consumer" VARCHAR(80) NOT NULL,
    "message_id" UUID NOT NULL,
    "processed_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_messages_pkey" PRIMARY KEY ("consumer","message_id")
);

-- CreateTable
CREATE TABLE "document_sequences" (
    "scope" VARCHAR(20) NOT NULL,
    "period" INTEGER NOT NULL,
    "next_value" BIGINT NOT NULL,

    CONSTRAINT "document_sequences_pkey" PRIMARY KEY ("scope","period")
);

-- CreateTable
CREATE TABLE "status_history" (
    "id" UUID NOT NULL,
    "entity_type" VARCHAR(40) NOT NULL,
    "entity_id" UUID NOT NULL,
    "from_status" VARCHAR(30),
    "to_status" VARCHAR(30) NOT NULL,
    "actor_id" UUID,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_trail" (
    "id" UUID NOT NULL,
    "entity_type" VARCHAR(40) NOT NULL,
    "entity_id" UUID NOT NULL,
    "action" "AuditAction" NOT NULL,
    "changes" JSONB NOT NULL,
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_trail_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "scope" VARCHAR(150) NOT NULL,
    "key" VARCHAR(100) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "response_code" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("scope","key")
);

-- CreateTable
CREATE TABLE "suppliers" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "contact_name" VARCHAR(120),
    "phone" VARCHAR(20),
    "email" VARCHAR(254),
    "address" TEXT,
    "tax_number" VARCHAR(40),
    "default_currency" CHAR(3),
    "payment_terms_days" INTEGER,
    "notes" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_invoices" (
    "id" UUID NOT NULL,
    "doc_no" VARCHAR(30) NOT NULL,
    "supplier_invoice_no" VARCHAR(60),
    "supplier_id" UUID NOT NULL,
    "status" "PurchaseStatus" NOT NULL DEFAULT 'DRAFT',
    "inventory_status" "SyncStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "inventory_error" TEXT,
    "invoice_date" DATE NOT NULL,
    "due_date" DATE,
    "currency" CHAR(3) NOT NULL,
    "fx_rate" DECIMAL(18,6) NOT NULL,
    "subtotal" DECIMAL(18,2) NOT NULL,
    "tax_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(18,2) NOT NULL,
    "total_base" DECIMAL(18,2) NOT NULL,
    "paid_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "payment_status" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "note" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "confirmed_at" TIMESTAMPTZ(6),
    "confirmed_by" UUID,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "purchase_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_invoice_lines" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "unit_price" DECIMAL(18,6) NOT NULL,
    "discount_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "line_total" DECIMAL(18,2) NOT NULL,
    "unit_cost_base" DECIMAL(18,6) NOT NULL,

    CONSTRAINT "purchase_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_payments" (
    "id" UUID NOT NULL,
    "doc_no" VARCHAR(30) NOT NULL,
    "supplier_id" UUID NOT NULL,
    "status" "PaymentDocStatus" NOT NULL DEFAULT 'CONFIRMED',
    "payment_date" DATE NOT NULL,
    "tender_currency" CHAR(3) NOT NULL,
    "tender_amount" DECIMAL(18,2) NOT NULL,
    "fx_rate" DECIMAL(18,6) NOT NULL,
    "base_amount" DECIMAL(18,2) NOT NULL,
    "settle_currency" CHAR(3) NOT NULL,
    "settle_amount" DECIMAL(18,2) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "account_id" UUID,
    "reference" VARCHAR(80),
    "note" TEXT,
    "voided_at" TIMESTAMPTZ(6),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "supplier_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_payment_allocations" (
    "id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "voided_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_payment_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_ledger_entries" (
    "id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "fx_rate" DECIMAL(18,6) NOT NULL,
    "base_amount" DECIMAL(18,2) NOT NULL,
    "entry_type" "PartyEntryType" NOT NULL,
    "source_type" VARCHAR(30) NOT NULL,
    "source_id" UUID,
    "reversal_of_id" UUID,
    "business_date" DATE NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    "created_by" UUID,
    "idempotency_key" VARCHAR(160) NOT NULL,

    CONSTRAINT "supplier_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbox_events_occurred_at_idx" ON "outbox_events"("occurred_at") WHERE ("published_at" IS NULL);

-- CreateIndex
CREATE INDEX "status_history_entity_type_entity_id_created_at_idx" ON "status_history"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "suppliers_code_key" ON "suppliers"("code");

-- CreateIndex
CREATE INDEX "suppliers_name_idx" ON "suppliers"("name");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_invoices_doc_no_key" ON "purchase_invoices"("doc_no");

-- CreateIndex
CREATE INDEX "purchase_invoices_supplier_id_invoice_date_idx" ON "purchase_invoices"("supplier_id", "invoice_date");

-- CreateIndex
CREATE INDEX "purchase_invoices_status_idx" ON "purchase_invoices"("status");

-- CreateIndex
CREATE INDEX "purchase_invoices_payment_status_due_date_idx" ON "purchase_invoices"("payment_status", "due_date");

-- CreateIndex
CREATE INDEX "purchase_invoice_lines_item_id_idx" ON "purchase_invoice_lines"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_invoice_lines_invoice_id_line_no_key" ON "purchase_invoice_lines"("invoice_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_payments_doc_no_key" ON "supplier_payments"("doc_no");

-- CreateIndex
CREATE INDEX "supplier_payments_supplier_id_payment_date_idx" ON "supplier_payments"("supplier_id", "payment_date");

-- CreateIndex
CREATE INDEX "supplier_payment_allocations_payment_id_idx" ON "supplier_payment_allocations"("payment_id");

-- CreateIndex
CREATE INDEX "supplier_payment_allocations_invoice_id_idx" ON "supplier_payment_allocations"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_ledger_entries_idempotency_key_key" ON "supplier_ledger_entries"("idempotency_key");

-- CreateIndex
CREATE INDEX "supplier_ledger_entries_supplier_id_currency_occurred_at_idx" ON "supplier_ledger_entries"("supplier_id", "currency", "occurred_at");

-- CreateIndex
CREATE INDEX "supplier_ledger_entries_source_type_source_id_idx" ON "supplier_ledger_entries"("source_type", "source_id");

-- AddForeignKey
ALTER TABLE "purchase_invoices" ADD CONSTRAINT "purchase_invoices_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_invoice_lines" ADD CONSTRAINT "purchase_invoice_lines_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "supplier_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_payment_allocations" ADD CONSTRAINT "supplier_payment_allocations_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "purchase_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_ledger_entries" ADD CONSTRAINT "supplier_ledger_entries_supplier_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written CHECK constraints (02-conventions.md): Prisma does not declare
-- them, and these are the invariants the ledger and the documents rely on.
ALTER TABLE "purchase_invoices"
  ADD CONSTRAINT "purchase_invoices_fx_rate_positive" CHECK ("fx_rate" > 0),
  ADD CONSTRAINT "purchase_invoices_total_non_negative" CHECK ("total" >= 0),
  ADD CONSTRAINT "purchase_invoices_total_base_non_negative" CHECK ("total_base" >= 0),
  ADD CONSTRAINT "purchase_invoices_paid_amount_non_negative" CHECK ("paid_amount" >= 0);

ALTER TABLE "purchase_invoice_lines"
  ADD CONSTRAINT "purchase_invoice_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "purchase_invoice_lines_unit_price_non_negative" CHECK ("unit_price" >= 0),
  ADD CONSTRAINT "purchase_invoice_lines_discount_non_negative" CHECK ("discount_amount" >= 0),
  ADD CONSTRAINT "purchase_invoice_lines_line_total_non_negative" CHECK ("line_total" >= 0),
  ADD CONSTRAINT "purchase_invoice_lines_unit_cost_base_non_negative" CHECK ("unit_cost_base" >= 0);

ALTER TABLE "supplier_payments"
  ADD CONSTRAINT "supplier_payments_fx_rate_positive" CHECK ("fx_rate" > 0),
  ADD CONSTRAINT "supplier_payments_tender_amount_positive" CHECK ("tender_amount" > 0),
  ADD CONSTRAINT "supplier_payments_base_amount_positive" CHECK ("base_amount" > 0),
  ADD CONSTRAINT "supplier_payments_settle_amount_positive" CHECK ("settle_amount" > 0);

ALTER TABLE "supplier_payment_allocations"
  ADD CONSTRAINT "supplier_payment_allocations_amount_positive" CHECK ("amount" > 0);

ALTER TABLE "supplier_ledger_entries"
  ADD CONSTRAINT "supplier_ledger_entries_fx_rate_positive" CHECK ("fx_rate" > 0);
