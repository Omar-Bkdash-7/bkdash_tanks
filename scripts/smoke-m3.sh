#!/usr/bin/env bash
#
# scripts/smoke-m3.sh — the M3.7 acceptance walk (docs/tasks/m3.md):
#
#   login (bootstrap ADMIN) → create a material and a product → create a
#   supplier and buy the material → define and activate a recipe → plan a run,
#   correct its consumption (so the waste report has a difference) → complete
#   it → the finished-product balance rises, at a unit cost equal to the
#   material cost divided by the good quantity → the waste report shows the
#   entered difference.
#
# Everything is HTTP against the platform of `npm run k8s:up` on kind; the
# login code is read from Mailpit:
#
#   npm run k8s:up
#   kubectl -n bkdash port-forward svc/mailpit 8025:8025 &
#   scripts/smoke-m3.sh
#
# The arithmetic the walk pins: 95 KG consumed at 10 = 950 for 8 good units →
# 118.75 per unit, and a plan of 90 against an actual of 95 → 5 of waste.
#
# No jq is assumed; the script exits non-zero on the first surprise.
set -euo pipefail

GATEWAY_URL="${GATEWAY_URL:-http://localhost:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@bkdash.local}"
MAIL_TIMEOUT_SECONDS="${MAIL_TIMEOUT_SECONDS:-90}"
APPLY_TIMEOUT_SECONDS="${APPLY_TIMEOUT_SECONDS:-180}"

BODY_FILE="$(mktemp)"
trap 'rm -f "$BODY_FILE"' EXIT

STATUS=""
BODY=""
TOKEN=""

say() { printf '\n== %s\n' "$1"; }
die() {
  printf '\nFAIL — %s\n' "$1" >&2
  exit 1
}

json_string() {
  printf '%s' "$1" |
    grep -o "\"$2\":\"[^\"]*\"" | head -1 | cut -d'"' -f4 || true
}

json_number() {
  printf '%s' "$1" |
    grep -o "\"$2\":[0-9.]*" | head -1 | cut -d: -f2 || true
}

request() {
  local method=$1 path=$2 data=${3:-}
  local args=(-sS -o "$BODY_FILE" -w '%{http_code}' -X "$method")
  if [ -n "$TOKEN" ]; then args+=(-H "Authorization: Bearer $TOKEN"); fi
  if [ -n "$data" ]; then
    args+=(-H 'content-type: application/json' --data "$data")
  fi
  STATUS="$(curl "${args[@]}" "$GATEWAY_URL$path")"
  BODY="$(cat "$BODY_FILE")"
}

expect_status() {
  if [ "$STATUS" != "$1" ]; then die "$2: expected HTTP $1, got $STATUS — $BODY"; fi
}

deadline_in() { echo $(($(date +%s) + $1)); }

say "1/9 request the login code for $ADMIN_EMAIL"
request POST /v1/auth/otp/request "{\"email\":\"$ADMIN_EMAIL\"}"
expect_status 202 "otp request"

say "2/9 read the code from Mailpit"
DEADLINE="$(deadline_in "$MAIL_TIMEOUT_SECONDS")"
CODE=""
while [ -z "$CODE" ] && [ "$(date +%s)" -lt "$DEADLINE" ]; do
  MESSAGE="$(curl -sS "$MAILPIT_URL/api/v1/search?query=to:$ADMIN_EMAIL" || true)"
  MESSAGE_ID="$(json_string "$MESSAGE" ID)"
  if [ -n "$MESSAGE_ID" ]; then
    MESSAGE="$(curl -sS "$MAILPIT_URL/api/v1/message/$MESSAGE_ID" || true)"
    CODE="$(printf '%s' "$MESSAGE" | grep -oE '\b[0-9]{6}\b' | head -1 || true)"
  fi
  [ -n "$CODE" ] || sleep 2
done
if [ -z "$CODE" ]; then die "the Mailpit message carried no login code"; fi

say "3/9 verify the code"
request POST /v1/auth/otp/verify "{\"email\":\"$ADMIN_EMAIL\",\"code\":\"$CODE\"}"
expect_status 200 "otp verify"
TOKEN="$(json_string "$BODY" accessToken)"
if [ -z "$TOKEN" ]; then die "the verify response carried no accessToken"; fi

say "4/9 create the material and the product"
request POST /v1/items \
  '{"sku":"SMOKE-M3-RAW","type":"RAW_MATERIAL","name":"Smoke steel","unitCode":"KG"}'
expect_status 201 "create material"
RAW_ID="$(json_string "$BODY" itemId)"
request POST /v1/items \
  '{"sku":"SMOKE-M3-PROD","type":"FINISHED_GOOD","name":"Smoke tank","unitCode":"PCS"}'
expect_status 201 "create product"
PRODUCT_ID="$(json_string "$BODY" itemId)"

say "5/9 buy 100 KG at 10 (fx 1) so the average is 10"
request POST /v1/suppliers '{"code":"SMOKE-M3-SUP","name":"Smoke supplier"}'
expect_status 201 "create supplier"
SUPPLIER_ID="$(json_string "$BODY" supplierId)"
request POST /v1/purchase-invoices \
  "{\"supplierId\":\"$SUPPLIER_ID\",\"supplierInvoiceNo\":\"SMOKE-M3-1\",\"invoiceDate\":\"2026-08-01\",\"currency\":\"USD\",\"fxRate\":\"1\",\"lines\":[{\"itemId\":\"$RAW_ID\",\"quantity\":\"100\",\"unitPrice\":\"10\"}]}"
expect_status 201 "draft invoice"
INVOICE_ID="$(json_string "$BODY" invoiceId)"
request POST "/v1/purchase-invoices/$INVOICE_ID/confirm" ''
expect_status 200 "confirm invoice"

say "6/9 define and activate the recipe (10 KG per unit)"
request POST /v1/boms \
  "{\"itemId\":\"$PRODUCT_ID\",\"lines\":[{\"materialItemId\":\"$RAW_ID\",\"quantityPerUnit\":\"10\"}]}"
expect_status 201 "create recipe"
BOM_ID="$(json_string "$BODY" bomId)"
request POST "/v1/boms/$BOM_ID/activate" ''
expect_status 200 "activate recipe"

say "7/9 plan the run (8 good, 1 rejected) and enter 95 KG consumed"
request POST /v1/production-runs \
  "{\"businessDate\":\"2026-08-02\",\"outputs\":[{\"bomId\":\"$BOM_ID\",\"goodQty\":\"8\",\"rejectQty\":\"1\"}]}"
expect_status 201 "create run"
RUN_ID="$(json_string "$BODY" runId)"
request PATCH "/v1/production-runs/$RUN_ID" \
  "{\"materials\":[{\"materialItemId\":\"$RAW_ID\",\"actualQty\":\"95\"}]}"
expect_status 200 "edit the consumption"

say "8/9 complete the run and wait for inventory"
request POST "/v1/production-runs/$RUN_ID/complete" '{}'
expect_status 200 "complete run"
DEADLINE="$(deadline_in "$APPLY_TIMEOUT_SECONDS")"
INVENTORY_STATUS=""
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  request GET "/v1/production-runs/$RUN_ID"
  INVENTORY_STATUS="$(json_string "$BODY" inventoryStatus)"
  [ "$INVENTORY_STATUS" = "APPLIED" ] && break
  [ "$INVENTORY_STATUS" = "FAILED" ] && die "inventory rejected the run — $BODY"
  sleep 2
done
if [ "$INVENTORY_STATUS" != "APPLIED" ]; then
  die "the run did not reach APPLIED ($INVENTORY_STATUS)"
fi

say "9/9 the balance, the unit cost and the waste report"
request GET "/v1/stock/balances?itemId=$PRODUCT_ID"
expect_status 200 "product balance"
ON_HAND="$(json_number "$BODY" onHand)"
UNIT_COST="$(json_number "$BODY" avgCostBase)"
if [ "$ON_HAND" != "8" ]; then
  die "onHand is $ON_HAND, expected 8"
fi
# 95 KG x 10 = 950 for 8 good units = 118.75 each.
EXPECTED_UNIT="118.75"
if [ "$UNIT_COST" != "$EXPECTED_UNIT" ]; then
  die "avgCostBase is $UNIT_COST, expected $EXPECTED_UNIT"
fi
printf 'balance: onHand=%s, avgCostBase=%s\n' "$ON_HAND" "$UNIT_COST"

request GET "/v1/production-runs/reports/waste?from=2026-08-01&to=2026-08-31"
expect_status 200 "waste report"
WASTE="$(json_number "$BODY" wasteQty)"
PLANNED="$(json_number "$BODY" plannedQty)"
ACTUAL="$(json_number "$BODY" actualQty)"
if [ "$PLANNED" != "90" ] || [ "$ACTUAL" != "95" ] || [ "$WASTE" != "5" ]; then
  die "waste report is planned=$PLANNED actual=$ACTUAL waste=$WASTE, expected 90/95/5"
fi
printf 'waste: planned=%s, actual=%s, difference=%s\n' "$PLANNED" "$ACTUAL" "$WASTE"

printf '\nPASS — M3.7 smoke: buy → recipe → run → complete → cost 118.75, waste 5\n'
