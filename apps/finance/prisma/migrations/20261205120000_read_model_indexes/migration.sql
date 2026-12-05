-- Read-model indexes for the P0.6 list routes:
-- transfers filter by either account and read newest first; the FX history
-- reads newest first without a currency filter.

CREATE INDEX "account_transfers_from_account_id_transfer_date_idx"
  ON "account_transfers" ("from_account_id", "transfer_date" DESC);

CREATE INDEX "account_transfers_to_account_id_transfer_date_idx"
  ON "account_transfers" ("to_account_id", "transfer_date" DESC);

CREATE INDEX "exchange_rates_effective_at_id_idx"
  ON "exchange_rates" ("effective_at" DESC, "id" DESC);
