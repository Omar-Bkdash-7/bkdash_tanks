-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'DELETE');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- CreateEnum
CREATE TYPE "CustomerType" AS ENUM ('WHOLESALE', 'RETAIL', 'WALK_IN');

-- CreateEnum
CREATE TYPE "CustomerStatus" AS ENUM ('PENDING_APPROVAL', 'ACTIVE', 'BLOCKED', 'MERGED');

-- CreateEnum
CREATE TYPE "OrderStatus" AS ENUM ('DRAFT', 'REQUESTED', 'CONFIRMED', 'PARTIALLY_INVOICED', 'INVOICED', 'CANCELLED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OrderSource" AS ENUM ('STAFF', 'CUSTOMER_APP');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED');

-- CreateEnum
CREATE TYPE "DeliveryMethod" AS ENUM ('PICKUP', 'DELIVERY');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('DRAFT', 'CONFIRMING', 'CONFIRMED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('UNPAID', 'PARTIAL', 'PAID');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'DELIVERED');

-- CreateEnum
CREATE TYPE "PaymentDocStatus" AS ENUM ('CONFIRMED', 'VOIDED');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CASH', 'BANK_TRANSFER', 'OTHER');

-- CreateEnum
CREATE TYPE "DocStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReturnCondition" AS ENUM ('RESTOCK', 'SCRAP');

-- CreateEnum
CREATE TYPE "PartyEntryType" AS ENUM ('OPENING_BALANCE', 'INVOICE', 'INVOICE_CANCEL', 'PAYMENT', 'PAYMENT_VOID', 'RETURN_CREDIT', 'ADJUSTMENT', 'WRITE_OFF');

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
CREATE TABLE "customers" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "type" "CustomerType" NOT NULL,
    "status" "CustomerStatus" NOT NULL DEFAULT 'ACTIVE',
    "name" VARCHAR(160) NOT NULL,
    "contact_name" VARCHAR(120),
    "phone" VARCHAR(20),
    "email" VARCHAR(254),
    "address" TEXT,
    "city" VARCHAR(80),
    "user_id" UUID,
    "price_list_id" UUID,
    "credit_limit_base" DECIMAL(18,2),
    "payment_terms_days" INTEGER,
    "tax_number" VARCHAR(40),
    "merged_into_id" UUID,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "customers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_lists" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "price_lists_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_list_items" (
    "id" UUID NOT NULL,
    "price_list_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "min_qty" DECIMAL(18,3) NOT NULL DEFAULT 1,
    "unit_price" DECIMAL(18,6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_by" UUID,

    CONSTRAINT "price_list_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_orders" (
    "id" UUID NOT NULL,
    "order_no" VARCHAR(30) NOT NULL,
    "customer_id" UUID NOT NULL,
    "status" "OrderStatus" NOT NULL DEFAULT 'DRAFT',
    "source" "OrderSource" NOT NULL,
    "reservation_status" "SyncStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "currency" CHAR(3) NOT NULL,
    "fx_rate" DECIMAL(18,6) NOT NULL,
    "order_date" DATE NOT NULL,
    "requested_delivery_date" DATE,
    "delivery_method" "DeliveryMethod" NOT NULL,
    "delivery_address" TEXT,
    "delivery_contact_name" VARCHAR(120),
    "delivery_contact_phone" VARCHAR(20),
    "delivery_fee" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "subtotal" DECIMAL(18,2) NOT NULL,
    "discount_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "tax_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(18,2) NOT NULL,
    "total_base" DECIMAL(18,2) NOT NULL,
    "customer_note" TEXT,
    "internal_note" TEXT,
    "reject_reason" TEXT,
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

    CONSTRAINT "sales_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_order_lines" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "unit_price" DECIMAL(18,6) NOT NULL,
    "discount_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "line_total" DECIMAL(18,2) NOT NULL,
    "invoiced_qty" DECIMAL(18,3) NOT NULL DEFAULT 0,

    CONSTRAINT "sales_order_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" UUID NOT NULL,
    "invoice_no" VARCHAR(30) NOT NULL,
    "order_id" UUID,
    "customer_id" UUID NOT NULL,
    "customer_name" VARCHAR(160) NOT NULL,
    "customer_phone" VARCHAR(20),
    "status" "InvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "payment_status" "PaymentStatus" NOT NULL DEFAULT 'UNPAID',
    "delivery_status" "DeliveryStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "stock_error" TEXT,
    "currency" CHAR(3) NOT NULL,
    "fx_rate" DECIMAL(18,6) NOT NULL,
    "invoice_date" DATE NOT NULL,
    "due_date" DATE,
    "delivery_method" "DeliveryMethod" NOT NULL,
    "delivery_address" TEXT,
    "delivery_fee" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "delivered_at" TIMESTAMPTZ(6),
    "subtotal" DECIMAL(18,2) NOT NULL,
    "discount_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "tax_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(18,2) NOT NULL,
    "total_base" DECIMAL(18,2) NOT NULL,
    "cogs_base" DECIMAL(18,4),
    "paid_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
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

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_lines" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "order_line_id" UUID,
    "line_no" INTEGER NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "unit_price" DECIMAL(18,6) NOT NULL,
    "discount_amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "line_total" DECIMAL(18,2) NOT NULL,
    "unit_cost_base" DECIMAL(18,6),
    "returned_qty" DECIMAL(18,3) NOT NULL DEFAULT 0,

    CONSTRAINT "invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "receipt_no" VARCHAR(30) NOT NULL,
    "customer_id" UUID NOT NULL,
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
    "received_by" UUID NOT NULL,
    "voided_at" TIMESTAMPTZ(6),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_allocations" (
    "id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL,
    "voided_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_returns" (
    "id" UUID NOT NULL,
    "return_no" VARCHAR(30) NOT NULL,
    "invoice_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "status" "DocStatus" NOT NULL DEFAULT 'DRAFT',
    "inventory_status" "SyncStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "reason" TEXT NOT NULL,
    "return_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "fx_rate" DECIMAL(18,6) NOT NULL,
    "total" DECIMAL(18,2) NOT NULL,
    "total_base" DECIMAL(18,2) NOT NULL,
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

    CONSTRAINT "sales_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_return_lines" (
    "id" UUID NOT NULL,
    "return_id" UUID NOT NULL,
    "invoice_line_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "unit_price" DECIMAL(18,6) NOT NULL,
    "line_total" DECIMAL(18,2) NOT NULL,
    "condition" "ReturnCondition" NOT NULL,

    CONSTRAINT "sales_return_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_ledger_entries" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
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

    CONSTRAINT "customer_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbox_events_occurred_at_idx" ON "outbox_events"("occurred_at") WHERE ("published_at" IS NULL);

-- CreateIndex
CREATE INDEX "status_history_entity_type_entity_id_created_at_idx" ON "status_history"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "customers_code_key" ON "customers"("code");

-- CreateIndex
CREATE UNIQUE INDEX "customers_user_id_key" ON "customers"("user_id");

-- CreateIndex
CREATE INDEX "customers_type_status_idx" ON "customers"("type", "status");

-- CreateIndex
CREATE INDEX "customers_name_idx" ON "customers"("name");

-- CreateIndex
CREATE INDEX "customers_phone_idx" ON "customers"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "price_lists_code_key" ON "price_lists"("code");

-- CreateIndex
CREATE INDEX "price_list_items_item_id_idx" ON "price_list_items"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "price_list_items_price_list_id_item_id_currency_min_qty_key" ON "price_list_items"("price_list_id", "item_id", "currency", "min_qty");

-- CreateIndex
CREATE UNIQUE INDEX "sales_orders_order_no_key" ON "sales_orders"("order_no");

-- CreateIndex
CREATE INDEX "sales_orders_customer_id_order_date_idx" ON "sales_orders"("customer_id", "order_date");

-- CreateIndex
CREATE INDEX "sales_orders_status_idx" ON "sales_orders"("status");

-- CreateIndex
CREATE UNIQUE INDEX "sales_order_lines_order_id_line_no_key" ON "sales_order_lines"("order_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_invoice_no_key" ON "invoices"("invoice_no");

-- CreateIndex
CREATE INDEX "invoices_customer_id_invoice_date_idx" ON "invoices"("customer_id", "invoice_date");

-- CreateIndex
CREATE INDEX "invoices_status_idx" ON "invoices"("status");

-- CreateIndex
CREATE INDEX "invoices_payment_status_due_date_idx" ON "invoices"("payment_status", "due_date");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_lines_invoice_id_line_no_key" ON "invoice_lines"("invoice_id", "line_no");

-- CreateIndex
CREATE UNIQUE INDEX "payments_receipt_no_key" ON "payments"("receipt_no");

-- CreateIndex
CREATE INDEX "payments_customer_id_payment_date_idx" ON "payments"("customer_id", "payment_date");

-- CreateIndex
CREATE INDEX "payment_allocations_payment_id_idx" ON "payment_allocations"("payment_id");

-- CreateIndex
CREATE INDEX "payment_allocations_invoice_id_idx" ON "payment_allocations"("invoice_id");

-- CreateIndex
CREATE UNIQUE INDEX "sales_returns_return_no_key" ON "sales_returns"("return_no");

-- CreateIndex
CREATE INDEX "sales_returns_customer_id_return_date_idx" ON "sales_returns"("customer_id", "return_date");

-- CreateIndex
CREATE INDEX "sales_returns_status_idx" ON "sales_returns"("status");

-- CreateIndex
CREATE INDEX "sales_return_lines_invoice_line_id_idx" ON "sales_return_lines"("invoice_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "customer_ledger_entries_idempotency_key_key" ON "customer_ledger_entries"("idempotency_key");

-- CreateIndex
CREATE INDEX "customer_ledger_entries_customer_id_currency_occurred_at_idx" ON "customer_ledger_entries"("customer_id", "currency", "occurred_at");

-- CreateIndex
CREATE INDEX "customer_ledger_entries_source_type_source_id_idx" ON "customer_ledger_entries"("source_type", "source_id");

-- AddForeignKey
ALTER TABLE "customers" ADD CONSTRAINT "customers_price_list_id_fkey" FOREIGN KEY ("price_list_id") REFERENCES "price_lists"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_list_items" ADD CONSTRAINT "price_list_items_price_list_id_fkey" FOREIGN KEY ("price_list_id") REFERENCES "price_lists"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_orders" ADD CONSTRAINT "sales_orders_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_order_lines" ADD CONSTRAINT "sales_order_lines_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sales_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "sales_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_order_line_id_fkey" FOREIGN KEY ("order_line_id") REFERENCES "sales_order_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_returns" ADD CONSTRAINT "sales_returns_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_return_lines" ADD CONSTRAINT "sales_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "sales_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sales_return_lines" ADD CONSTRAINT "sales_return_lines_invoice_line_id_fkey" FOREIGN KEY ("invoice_line_id") REFERENCES "invoice_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_ledger_entries" ADD CONSTRAINT "customer_ledger_entries_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written constraints (02-conventions.md): Prisma declares neither CHECK
-- constraints nor partial unique indexes, so the rules of 08-sales.md live
-- here, below the service, where a raw SQL path cannot bypass them.

-- One default price list at a time (the M4.1 verify item). Naming the default
-- is what `price resolution with no customer` uses; two defaults would make
-- that choice ambiguous.
CREATE UNIQUE INDEX "price_lists_one_default" ON "price_lists"("is_default") WHERE "is_default" = true;

ALTER TABLE "customers"
  ADD CONSTRAINT "customers_credit_limit_non_negative" CHECK ("credit_limit_base" IS NULL OR "credit_limit_base" >= 0),
  ADD CONSTRAINT "customers_payment_terms_non_negative" CHECK ("payment_terms_days" IS NULL OR "payment_terms_days" >= 0),
  ADD CONSTRAINT "customers_merged_has_target" CHECK ("status" <> 'MERGED' OR "merged_into_id" IS NOT NULL);

ALTER TABLE "price_list_items"
  ADD CONSTRAINT "price_list_items_min_qty_positive" CHECK ("min_qty" > 0),
  ADD CONSTRAINT "price_list_items_unit_price_non_negative" CHECK ("unit_price" >= 0);

ALTER TABLE "sales_orders"
  ADD CONSTRAINT "sales_orders_version_positive" CHECK ("version" >= 1),
  ADD CONSTRAINT "sales_orders_fx_rate_positive" CHECK ("fx_rate" > 0),
  ADD CONSTRAINT "sales_orders_amounts_non_negative" CHECK ("delivery_fee" >= 0 AND "subtotal" >= 0 AND "discount_amount" >= 0 AND "tax_amount" >= 0 AND "total" >= 0 AND "total_base" >= 0);

ALTER TABLE "sales_order_lines"
  ADD CONSTRAINT "sales_order_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "sales_order_lines_unit_price_non_negative" CHECK ("unit_price" >= 0),
  ADD CONSTRAINT "sales_order_lines_amounts_non_negative" CHECK ("discount_amount" >= 0 AND "line_total" >= 0),
  ADD CONSTRAINT "sales_order_lines_invoiced_qty_range" CHECK ("invoiced_qty" >= 0 AND "invoiced_qty" <= "quantity");

ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_version_positive" CHECK ("version" >= 1),
  ADD CONSTRAINT "invoices_fx_rate_positive" CHECK ("fx_rate" > 0),
  ADD CONSTRAINT "invoices_amounts_non_negative" CHECK ("delivery_fee" >= 0 AND "subtotal" >= 0 AND "discount_amount" >= 0 AND "tax_amount" >= 0 AND "total" >= 0 AND "total_base" >= 0),
  ADD CONSTRAINT "invoices_paid_amount_non_negative" CHECK ("paid_amount" >= 0),
  ADD CONSTRAINT "invoices_cogs_base_non_negative" CHECK ("cogs_base" IS NULL OR "cogs_base" >= 0);

ALTER TABLE "invoice_lines"
  ADD CONSTRAINT "invoice_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "invoice_lines_unit_price_non_negative" CHECK ("unit_price" >= 0),
  ADD CONSTRAINT "invoice_lines_amounts_non_negative" CHECK ("discount_amount" >= 0 AND "line_total" >= 0),
  ADD CONSTRAINT "invoice_lines_unit_cost_non_negative" CHECK ("unit_cost_base" IS NULL OR "unit_cost_base" >= 0),
  ADD CONSTRAINT "invoice_lines_returned_qty_range" CHECK ("returned_qty" >= 0 AND "returned_qty" <= "quantity");

ALTER TABLE "payments"
  ADD CONSTRAINT "payments_tender_amount_positive" CHECK ("tender_amount" > 0),
  ADD CONSTRAINT "payments_settle_amount_positive" CHECK ("settle_amount" > 0),
  ADD CONSTRAINT "payments_base_amount_positive" CHECK ("base_amount" > 0),
  ADD CONSTRAINT "payments_fx_rate_positive" CHECK ("fx_rate" > 0);

ALTER TABLE "payment_allocations"
  ADD CONSTRAINT "payment_allocations_amount_positive" CHECK ("amount" > 0);

ALTER TABLE "sales_returns"
  ADD CONSTRAINT "sales_returns_version_positive" CHECK ("version" >= 1),
  ADD CONSTRAINT "sales_returns_fx_rate_positive" CHECK ("fx_rate" > 0),
  ADD CONSTRAINT "sales_returns_total_non_negative" CHECK ("total" >= 0 AND "total_base" >= 0);

ALTER TABLE "sales_return_lines"
  ADD CONSTRAINT "sales_return_lines_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "sales_return_lines_unit_price_non_negative" CHECK ("unit_price" >= 0),
  ADD CONSTRAINT "sales_return_lines_line_total_non_negative" CHECK ("line_total" >= 0);

ALTER TABLE "customer_ledger_entries"
  ADD CONSTRAINT "customer_ledger_entries_fx_rate_positive" CHECK ("fx_rate" > 0),
  ADD CONSTRAINT "customer_ledger_entries_idempotency_key_present" CHECK (length(btrim("idempotency_key")) > 0);
