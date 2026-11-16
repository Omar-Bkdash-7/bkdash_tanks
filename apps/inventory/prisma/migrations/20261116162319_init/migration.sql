-- ---------------------------------------------------------------------------
-- Hand-written SQL, must run BEFORE the generated statements below: the
-- trigram index on items.name needs the extension that provides its operator
-- class (docs/design/02-conventions.md "Constraints"). Prisma does not model
-- extensions, so this line cannot live in the schema.
-- ---------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'DELETE');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- CreateEnum
CREATE TYPE "UnitKind" AS ENUM ('WEIGHT', 'VOLUME', 'COUNT', 'LENGTH');

-- CreateEnum
CREATE TYPE "ItemType" AS ENUM ('RAW_MATERIAL', 'CONSUMABLE', 'FINISHED_GOOD', 'TRADED_GOOD');

-- CreateEnum
CREATE TYPE "TankShape" AS ENUM ('VERTICAL_CYLINDER', 'HORIZONTAL_CYLINDER', 'RECTANGULAR', 'CONICAL', 'OTHER');

-- CreateEnum
CREATE TYPE "MovementType" AS ENUM ('OPENING', 'PURCHASE', 'PRODUCTION_CONSUME', 'PRODUCTION_OUTPUT', 'FUEL_CONSUMPTION', 'SALE', 'SALE_RETURN', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "StockSourceType" AS ENUM ('PURCHASE_INVOICE', 'PRODUCTION_RUN', 'FUEL_USAGE', 'SALES_INVOICE', 'SALES_RETURN', 'STOCK_ADJUSTMENT');

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('ACTIVE', 'COMPLETED');

-- CreateEnum
CREATE TYPE "AdjustmentType" AS ENUM ('OPENING', 'STOCKTAKE', 'MANUAL');

-- CreateEnum
CREATE TYPE "DocStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'CANCELLED');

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
CREATE TABLE "units" (
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "name_en" VARCHAR(40),
    "kind" "UnitKind" NOT NULL,

    CONSTRAINT "units_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "item_categories" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "name_en" VARCHAR(80),
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "item_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "items" (
    "id" UUID NOT NULL,
    "sku" VARCHAR(40) NOT NULL,
    "barcode" VARCHAR(64),
    "type" "ItemType" NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "name_en" VARCHAR(160),
    "description" TEXT,
    "category_id" UUID,
    "unit_code" VARCHAR(10) NOT NULL,
    "group_code" VARCHAR(40),
    "min_stock_level" DECIMAL(18,3),
    "allow_negative" BOOLEAN NOT NULL,
    "image_key" VARCHAR(200),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tank_specs" (
    "item_id" UUID NOT NULL,
    "capacity_liters" INTEGER NOT NULL,
    "shape" "TankShape" NOT NULL,
    "color" VARCHAR(30) NOT NULL,
    "layers" SMALLINT,
    "height_mm" INTEGER,
    "diameter_mm" INTEGER,
    "length_mm" INTEGER,
    "width_mm" INTEGER,
    "weight_kg" DECIMAL(10,2),
    "warranty_months" SMALLINT,

    CONSTRAINT "tank_specs_pkey" PRIMARY KEY ("item_id")
);

-- CreateTable
CREATE TABLE "stock_balances" (
    "item_id" UUID NOT NULL,
    "on_hand" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "reserved" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "avg_cost_base" DECIMAL(18,6) NOT NULL DEFAULT 0,
    "value_base" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "last_movement_at" TIMESTAMPTZ(6),
    "low_stock_alerted_at" TIMESTAMPTZ(6),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "stock_balances_pkey" PRIMARY KEY ("item_id")
);

-- CreateTable
CREATE TABLE "stock_movements" (
    "id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "type" "MovementType" NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "unit_cost_base" DECIMAL(18,6) NOT NULL,
    "value_base" DECIMAL(18,4) NOT NULL,
    "balance_after" DECIMAL(18,3) NOT NULL,
    "avg_cost_after" DECIMAL(18,6) NOT NULL,
    "source_type" "StockSourceType" NOT NULL,
    "source_id" UUID NOT NULL,
    "source_line_id" UUID,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "reversal_of_id" UUID,
    "business_date" DATE NOT NULL,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "note" TEXT,
    "created_by" UUID,

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_reservations" (
    "id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "consumed_qty" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "released_qty" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "status" "ReservationStatus" NOT NULL DEFAULT 'ACTIVE',
    "source_type" VARCHAR(30) NOT NULL,
    "source_id" UUID NOT NULL,
    "source_line_id" UUID NOT NULL,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "reserved_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "stock_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_adjustments" (
    "id" UUID NOT NULL,
    "doc_no" VARCHAR(30) NOT NULL,
    "type" "AdjustmentType" NOT NULL,
    "status" "DocStatus" NOT NULL DEFAULT 'DRAFT',
    "reason" TEXT,
    "business_date" DATE NOT NULL,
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

    CONSTRAINT "stock_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_adjustment_lines" (
    "id" UUID NOT NULL,
    "adjustment_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "system_qty" DECIMAL(18,3) NOT NULL,
    "counted_qty" DECIMAL(18,3),
    "delta_qty" DECIMAL(18,3) NOT NULL,
    "unit_cost_base" DECIMAL(18,6),
    "note" TEXT,

    CONSTRAINT "stock_adjustment_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbox_events_occurred_at_idx" ON "outbox_events"("occurred_at") WHERE ("published_at" IS NULL);

-- CreateIndex
CREATE INDEX "status_history_entity_type_entity_id_created_at_idx" ON "status_history"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE INDEX "item_categories_is_active_sort_order_idx" ON "item_categories"("is_active", "sort_order");

-- CreateIndex
CREATE UNIQUE INDEX "items_sku_key" ON "items"("sku");

-- CreateIndex
CREATE UNIQUE INDEX "items_barcode_key" ON "items"("barcode");

-- CreateIndex
CREATE INDEX "items_type_is_active_idx" ON "items"("type", "is_active");

-- CreateIndex
CREATE INDEX "items_category_id_idx" ON "items"("category_id");

-- CreateIndex
CREATE INDEX "items_group_code_idx" ON "items"("group_code");

-- CreateIndex
CREATE INDEX "items_name_trgm_idx" ON "items" USING GIN ("name" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "tank_specs_capacity_liters_idx" ON "tank_specs"("capacity_liters");

-- CreateIndex
CREATE INDEX "tank_specs_shape_idx" ON "tank_specs"("shape");

-- CreateIndex
CREATE INDEX "tank_specs_color_idx" ON "tank_specs"("color");

-- CreateIndex
CREATE UNIQUE INDEX "stock_movements_idempotency_key_key" ON "stock_movements"("idempotency_key");

-- CreateIndex
CREATE INDEX "stock_movements_item_id_occurred_at_idx" ON "stock_movements"("item_id", "occurred_at");

-- CreateIndex
CREATE INDEX "stock_movements_source_type_source_id_idx" ON "stock_movements"("source_type", "source_id");

-- CreateIndex
CREATE INDEX "stock_movements_business_date_idx" ON "stock_movements"("business_date");

-- CreateIndex
CREATE INDEX "stock_movements_reversal_of_id_idx" ON "stock_movements"("reversal_of_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_reservations_idempotency_key_key" ON "stock_reservations"("idempotency_key");

-- CreateIndex
CREATE INDEX "stock_reservations_item_id_status_idx" ON "stock_reservations"("item_id", "status");

-- CreateIndex
CREATE INDEX "stock_reservations_source_id_idx" ON "stock_reservations"("source_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_adjustments_doc_no_key" ON "stock_adjustments"("doc_no");

-- CreateIndex
CREATE INDEX "stock_adjustments_type_status_idx" ON "stock_adjustments"("type", "status");

-- CreateIndex
CREATE INDEX "stock_adjustments_business_date_idx" ON "stock_adjustments"("business_date");

-- CreateIndex
CREATE INDEX "stock_adjustment_lines_item_id_idx" ON "stock_adjustment_lines"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_adjustment_lines_adjustment_id_item_id_key" ON "stock_adjustment_lines"("adjustment_id", "item_id");

-- AddForeignKey
ALTER TABLE "items" ADD CONSTRAINT "items_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "item_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "items" ADD CONSTRAINT "items_unit_code_fkey" FOREIGN KEY ("unit_code") REFERENCES "units"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tank_specs" ADD CONSTRAINT "tank_specs_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_balances" ADD CONSTRAINT "stock_balances_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_reversal_of_id_fkey" FOREIGN KEY ("reversal_of_id") REFERENCES "stock_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_reservations" ADD CONSTRAINT "stock_reservations_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_adjustment_id_fkey" FOREIGN KEY ("adjustment_id") REFERENCES "stock_adjustments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_adjustment_lines" ADD CONSTRAINT "stock_adjustment_lines_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- ---------------------------------------------------------------------------
-- Hand-written SQL (docs/design/02-conventions.md "Constraints"): Prisma
-- cannot declare CHECK constraints, so the two rules docs/design/05-inventory.md
-- requires are written here. Named, so a failure names the rule.
-- ---------------------------------------------------------------------------

-- A movement is never zero (docs/design/05-inventory.md `stock_movements`).
ALTER TABLE "stock_movements"
  ADD CONSTRAINT "stock_movements_quantity_non_zero" CHECK ("quantity" <> 0);

-- `reserved` is the sum of active reservations and can never be negative.
ALTER TABLE "stock_balances"
  ADD CONSTRAINT "stock_balances_reserved_non_negative" CHECK ("reserved" >= 0);
