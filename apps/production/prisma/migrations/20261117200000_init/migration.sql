-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('CREATE', 'UPDATE', 'DELETE');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED');

-- CreateEnum
CREATE TYPE "EquipmentType" AS ENUM ('MACHINE', 'GENERATOR', 'MOLD', 'VEHICLE', 'OTHER');

-- CreateEnum
CREATE TYPE "EquipmentStatus" AS ENUM ('ACTIVE', 'MAINTENANCE', 'RETIRED');

-- CreateEnum
CREATE TYPE "BomStatus" AS ENUM ('DRAFT', 'ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "RunStatus" AS ENUM ('PLANNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'REVERSED');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'APPLIED', 'FAILED');

-- CreateEnum
CREATE TYPE "LogStatus" AS ENUM ('CONFIRMED', 'VOIDED');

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
CREATE TABLE "equipment" (
    "id" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" "EquipmentType" NOT NULL,
    "status" "EquipmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "default_fuel_item_id" UUID,
    "notes" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "equipment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "boms" (
    "id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "BomStatus" NOT NULL DEFAULT 'DRAFT',
    "name" VARCHAR(120),
    "notes" TEXT,
    "activated_at" TIMESTAMPTZ(6),
    "activated_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "boms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bom_lines" (
    "id" UUID NOT NULL,
    "bom_id" UUID NOT NULL,
    "material_item_id" UUID NOT NULL,
    "material_sku" VARCHAR(40) NOT NULL,
    "material_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "quantity_per_unit" DECIMAL(18,6) NOT NULL,
    "waste_percent" DECIMAL(5,2) NOT NULL DEFAULT 0,

    CONSTRAINT "bom_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "production_runs" (
    "id" UUID NOT NULL,
    "run_no" VARCHAR(30) NOT NULL,
    "status" "RunStatus" NOT NULL DEFAULT 'PLANNED',
    "inventory_status" "SyncStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "inventory_error" TEXT,
    "equipment_id" UUID,
    "shift" VARCHAR(20),
    "planned_date" DATE,
    "business_date" DATE,
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "sales_order_id" UUID,
    "material_cost_base" DECIMAL(18,4),
    "extra_cost_base" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "total_cost_base" DECIMAL(18,4),
    "note" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "cancelled_at" TIMESTAMPTZ(6),
    "cancelled_by" UUID,
    "cancel_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "production_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "production_run_outputs" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "item_id" UUID NOT NULL,
    "item_sku" VARCHAR(40) NOT NULL,
    "item_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "bom_id" UUID,
    "good_qty" DECIMAL(18,3) NOT NULL,
    "reject_qty" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "allocation_weight" DECIMAL(18,3),
    "unit_cost_base" DECIMAL(18,6),
    "total_cost_base" DECIMAL(18,4),

    CONSTRAINT "production_run_outputs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "production_run_materials" (
    "id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "material_item_id" UUID NOT NULL,
    "material_sku" VARCHAR(40) NOT NULL,
    "material_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "planned_qty" DECIMAL(18,3),
    "actual_qty" DECIMAL(18,3) NOT NULL,
    "unit_cost_base" DECIMAL(18,6),
    "total_cost_base" DECIMAL(18,4),

    CONSTRAINT "production_run_materials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fuel_usage_logs" (
    "id" UUID NOT NULL,
    "equipment_id" UUID NOT NULL,
    "fuel_item_id" UUID NOT NULL,
    "fuel_sku" VARCHAR(40) NOT NULL,
    "fuel_name" VARCHAR(160) NOT NULL,
    "unit_code" VARCHAR(10) NOT NULL,
    "quantity" DECIMAL(18,3) NOT NULL,
    "business_date" DATE NOT NULL,
    "run_id" UUID,
    "hours_run" DECIMAL(6,2),
    "status" "LogStatus" NOT NULL DEFAULT 'CONFIRMED',
    "inventory_status" "SyncStatus" NOT NULL DEFAULT 'PENDING',
    "unit_cost_base" DECIMAL(18,6),
    "total_cost_base" DECIMAL(18,4),
    "note" TEXT,
    "voided_at" TIMESTAMPTZ(6),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "created_by" UUID,
    "updated_by" UUID,

    CONSTRAINT "fuel_usage_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbox_events_occurred_at_idx" ON "outbox_events"("occurred_at") WHERE ("published_at" IS NULL);

-- CreateIndex
CREATE INDEX "status_history_entity_type_entity_id_created_at_idx" ON "status_history"("entity_type", "entity_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "equipment_code_key" ON "equipment"("code");

-- CreateIndex
CREATE INDEX "equipment_type_status_idx" ON "equipment"("type", "status");

-- CreateIndex
CREATE INDEX "boms_item_id_status_idx" ON "boms"("item_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "boms_item_id_version_key" ON "boms"("item_id", "version");

-- CreateIndex
CREATE INDEX "bom_lines_material_item_id_idx" ON "bom_lines"("material_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "bom_lines_bom_id_material_item_id_key" ON "bom_lines"("bom_id", "material_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "production_runs_run_no_key" ON "production_runs"("run_no");

-- CreateIndex
CREATE INDEX "production_runs_status_business_date_idx" ON "production_runs"("status", "business_date");

-- CreateIndex
CREATE INDEX "production_runs_equipment_id_idx" ON "production_runs"("equipment_id");

-- CreateIndex
CREATE INDEX "production_run_outputs_item_id_idx" ON "production_run_outputs"("item_id");

-- CreateIndex
CREATE UNIQUE INDEX "production_run_outputs_run_id_item_id_key" ON "production_run_outputs"("run_id", "item_id");

-- CreateIndex
CREATE INDEX "production_run_materials_material_item_id_idx" ON "production_run_materials"("material_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "production_run_materials_run_id_material_item_id_key" ON "production_run_materials"("run_id", "material_item_id");

-- CreateIndex
CREATE INDEX "fuel_usage_logs_equipment_id_business_date_idx" ON "fuel_usage_logs"("equipment_id", "business_date");

-- CreateIndex
CREATE INDEX "fuel_usage_logs_business_date_idx" ON "fuel_usage_logs"("business_date");

-- AddForeignKey
ALTER TABLE "bom_lines" ADD CONSTRAINT "bom_lines_bom_id_fkey" FOREIGN KEY ("bom_id") REFERENCES "boms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_runs" ADD CONSTRAINT "production_runs_equipment_id_fkey" FOREIGN KEY ("equipment_id") REFERENCES "equipment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_run_outputs" ADD CONSTRAINT "production_run_outputs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "production_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_run_outputs" ADD CONSTRAINT "production_run_outputs_bom_id_fkey" FOREIGN KEY ("bom_id") REFERENCES "boms"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "production_run_materials" ADD CONSTRAINT "production_run_materials_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "production_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fuel_usage_logs" ADD CONSTRAINT "fuel_usage_logs_equipment_id_fkey" FOREIGN KEY ("equipment_id") REFERENCES "equipment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fuel_usage_logs" ADD CONSTRAINT "fuel_usage_logs_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "production_runs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written constraints (02-conventions.md): Prisma declares neither CHECK
-- constraints nor partial unique indexes, so the rules of 07-production.md
-- live here, below the service, where a raw SQL path cannot bypass them.

-- One ACTIVE recipe per product (the M3.1 verify item). The history of a
-- product is its DRAFT and ARCHIVED versions plus at most one ACTIVE row; the
-- unique (item_id, version) above keeps the versions themselves distinct.
CREATE UNIQUE INDEX "boms_one_active_per_item" ON "boms"("item_id") WHERE "status" = 'ACTIVE';

-- A recipe line plans a real quantity, and waste is a percentage below 100.
ALTER TABLE "bom_lines"
  ADD CONSTRAINT "bom_lines_quantity_per_unit_positive" CHECK ("quantity_per_unit" > 0),
  ADD CONSTRAINT "bom_lines_waste_percent_range" CHECK ("waste_percent" >= 0 AND "waste_percent" < 100);

ALTER TABLE "boms"
  ADD CONSTRAINT "boms_version_positive" CHECK ("version" >= 1);

ALTER TABLE "production_runs"
  ADD CONSTRAINT "production_runs_version_positive" CHECK ("version" >= 1),
  ADD CONSTRAINT "production_runs_extra_cost_non_negative" CHECK ("extra_cost_base" >= 0);

-- An output exists to yield something: good plus rejected must be positive,
-- and the cost weight it is split by cannot be zero.
ALTER TABLE "production_run_outputs"
  ADD CONSTRAINT "production_run_outputs_good_qty_non_negative" CHECK ("good_qty" >= 0),
  ADD CONSTRAINT "production_run_outputs_reject_qty_non_negative" CHECK ("reject_qty" >= 0),
  ADD CONSTRAINT "production_run_outputs_quantity_positive" CHECK ("good_qty" + "reject_qty" > 0),
  ADD CONSTRAINT "production_run_outputs_allocation_weight_positive" CHECK ("allocation_weight" IS NULL OR "allocation_weight" > 0);

ALTER TABLE "production_run_materials"
  ADD CONSTRAINT "production_run_materials_actual_qty_non_negative" CHECK ("actual_qty" >= 0),
  ADD CONSTRAINT "production_run_materials_planned_qty_non_negative" CHECK ("planned_qty" IS NULL OR "planned_qty" >= 0);

ALTER TABLE "fuel_usage_logs"
  ADD CONSTRAINT "fuel_usage_logs_quantity_positive" CHECK ("quantity" > 0),
  ADD CONSTRAINT "fuel_usage_logs_hours_run_non_negative" CHECK ("hours_run" IS NULL OR "hours_run" >= 0);
