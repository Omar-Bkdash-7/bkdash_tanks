-- M5.8: the journal daily_metrics is projected from.
CREATE TABLE "daily_metric_facts" (
    "id" UUID NOT NULL,
    "metric_key" VARCHAR(60) NOT NULL,
    "dimension" VARCHAR(60) NOT NULL DEFAULT '',
    "currency" CHAR(3) NOT NULL,
    "amount" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "amount_base" DECIMAL(18,2) NOT NULL DEFAULT 0,
    "count" INTEGER NOT NULL DEFAULT 0,
    "business_date" DATE NOT NULL,
    "source_service" VARCHAR(30) NOT NULL,
    "source_type" VARCHAR(40) NOT NULL,
    "source_id" UUID NOT NULL,
    "reversal_of_id" UUID,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_metric_facts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "daily_metric_facts_idempotency_key_key" ON "daily_metric_facts"("idempotency_key");
CREATE INDEX "daily_metric_facts_business_date_idx" ON "daily_metric_facts"("business_date");
CREATE INDEX "daily_metric_facts_source_type_source_id_idx" ON "daily_metric_facts"("source_type", "source_id");
