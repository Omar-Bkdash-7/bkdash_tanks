#!/usr/bin/env bash
#
# scripts/smoke-m5.sh — the M5.10 acceptance walk (docs/tasks/m5.md): the whole
# M4 scenario, then the people-and-money half, and the reports checked against
# the table below.
#
#   the M4 walk (scripts/smoke-m4.sh) produces today's sales:
#     invoice 1,000 · return 250 · COGS 400 · two receipts: 600 SYP and 20 USD (400 SYP of base)
#
#   step                     quantity        unit      amount (SYP)
#   ----------------------   -------------   -------   -------------
#   expense RENT             —               —         200,000        (cash out)
#   advance to the worker    —               —         50,000         (cash out, recovered below)
#   payroll: 1 day           1 day × 100,000 —         100,000
#     + bonus               —               —         10,000
#     − deduction           —               —         5,000
#     − advance recovered   —               —         50,000
#     = net paid            —               —         55,000         (the wage event)
#   currency exchange        100 USD @ 15,000 —        1,500,000      (into SYP; −100 USD)
#   ----------------------   -------------   -------   -------------
#   profit and loss: revenue 1,000 − returns 250 − COGS 400 = gross 350
#                    − expenses 200,000 − wages 55,000 = net −254,650
#   cash flow SYP: in 600 (the first receipt) + 1,500,000 (the exchange)
#                  = 1,500,600
#                  out −(200,000 + 50,000 + 55,000) = −305,000   (a negative
#                  side, as the report's contract defines it)
#                  net 1,195,600 · closing 1,195,600
#   cash flow USD: in 20 (the second receipt, in the currency it was taken in)
#                  out −100 · net −80 · closing −80
#   netBase over both accounts: 1,195,600 + (400 − 1,500,000) = −304,000
#
#   Each account is reported in its own currency, so the 20 USD receipt is
#   USD 20 there and 400 SYP of base value in netBase — not 400 SYP of SYP
#   inflow. The exchange is money moved, not earned: the two transfer entries
#   carry +1,500,000 SYP and −1,500,000 SYP of base value, so they cancel in
#   netBase while they still show as a flow on each account.
#
# Everything is HTTP against the platform of `npm run k8s:up` on kind; the
# login code is read from Mailpit, which the wrapper reaches over a
# port-forward:
#
#   npm run k8s:up
#   bash scripts/mailpit-forward.sh scripts/smoke-m5.sh
#
# The M4 walk runs twice through the auth damper (once inside itself, once for
# the M5 half), so the script waits out AUTH_OTP_RESEND_INTERVAL_SECONDS rather
# than hammering it.
#
# The table is for the FIRST run of a factory day: the projections and the
# reports are per business date, so a second run on the same day adds its own
# sales and costs on top. A fresh cluster (`npm run k8s:down && npm run
# k8s:up`) or a new day is what makes the walk comparable again.
#
# No jq is assumed. Every step asserts, and the script exits non-zero on the
# first surprise, so `&&` chains and CI steps stay honest.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATEWAY_URL="${GATEWAY_URL:-http://localhost:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
ADMIN_EMAIL="${ADMIN_EMAIL:-admin@bkdash.local}"
READY_TIMEOUT_SECONDS="${READY_TIMEOUT_SECONDS:-180}"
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

# The LAST match of a field: the cash-flow report carries a `netBase` per
# account and the period's own at the end, so `json_string` would read a row.
json_string_last() {
  printf '%s' "$1" |
    grep -o "\"$2\":\"[^\"]*\"" | tail -1 | cut -d'"' -f4 || true
}

json_number() {
  printf '%s' "$1" |
    grep -o "\"$2\":[0-9.-]*" | head -1 | cut -d: -f2 || true
}

# "400.0000" and "400" are the same money; compare without trailing zeros.
norm() {
  case "$1" in
    *.*) printf '%s' "$1" | sed 's/0*$//; s/\.$//' ;;
    *) printf '%s' "$1" ;;
  esac
}

expect_number() {
  local actual=$1 expected=$2 what=$3
  if [ "$(norm "$actual")" != "$(norm "$expected")" ]; then
    die "$what is '${actual:-absent}', expected $expected — $BODY"
  fi
}

# The first flat object carrying "<field>":"<value>", whatever its key order.
# The finance snapshots are flat, so a field on the object is one grep away.
object_with() {
  printf '%s' "$1" |
    grep -o "{[^{}]*\"$2\":\"$3\"[^{}]*}" | head -1 || true
}

field_of() {
  printf '%s' "$1" |
    grep -o "\"$2\":[^,}]*" | head -1 | cut -d: -f2- | tr -d '"' || true
}

request() {
  local method=$1 path=$2 data=${3:-} key=${4:-}
  local args=(-sS -o "$BODY_FILE" -w '%{http_code}' -X "$method")
  if [ -n "$TOKEN" ]; then args+=(-H "Authorization: Bearer $TOKEN"); fi
  if [ -n "$key" ]; then args+=(-H "Idempotency-Key: $key"); fi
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
expired() { [ "$(date +%s)" -ge "$1" ]; }

# poll_report <path> <field> <expected> <what>
# Re-reads one report until a field holds the expected value: the services
# project the events asynchronously, so a number appears a moment after its
# document.
poll_report() {
  local path=$1 field=$2 expected=$3 what=$4
  local deadline value=""
  deadline=$(deadline_in "$APPLY_TIMEOUT_SECONDS")
  while :; do
    request GET "$path"
    expect_status 200 "read $what"
    value="$(json_string "$BODY" "$field")"
    if [ "$(norm "$value")" = "$(norm "$expected")" ]; then return 0; fi
    if expired "$deadline"; then
      die "$what stayed '${value:-absent}', expected $expected after ${APPLY_TIMEOUT_SECONDS}s — $BODY"
    fi
    sleep 3
  done
}

# --- the M4 scenario -------------------------------------------------------
say "0/9 the M4 walk: buy → produce → order → invoice → pay → return"
GATEWAY_URL="$GATEWAY_URL" MAILPIT_URL="$MAILPIT_URL" \
  ADMIN_EMAIL="$ADMIN_EMAIL" bash "$ROOT_DIR/scripts/smoke-m4.sh"

say "1/9 wait for the gateway and sign in for the M5 half"
deadline=$(deadline_in "$READY_TIMEOUT_SECONDS")
until curl -fsS "$GATEWAY_URL/health/ready" >/dev/null 2>&1; do
  if expired "$deadline"; then
    die "the gateway did not become ready within ${READY_TIMEOUT_SECONDS}s"
  fi
  sleep 2
done

newest_message_id() {
  curl -sS "$MAILPIT_URL/api/v1/search?query=to%3A${ADMIN_EMAIL}" |
    grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4 || true
}

MAIL_BEFORE="$(newest_message_id)"
RESEND_WAIT_SECONDS="${RESEND_WAIT_SECONDS:-61}"
MAIL_DEADLINE_SECONDS=$((MAIL_TIMEOUT_SECONDS + 3 * RESEND_WAIT_SECONDS))
deadline=$(deadline_in "$MAIL_DEADLINE_SECONDS")
MESSAGE_ID=""
while :; do
  request POST /v1/auth/otp/request "{\"email\":\"$ADMIN_EMAIL\"}"
  case "$STATUS" in
    202 | 429) ;;
    *) die "otp request answered $STATUS — $BODY" ;;
  esac
  wait_until=$(deadline_in 25)
  while :; do
    CANDIDATE="$(newest_message_id)"
    if [ -n "$CANDIDATE" ] && [ "$CANDIDATE" != "$MAIL_BEFORE" ]; then
      MESSAGE_ID="$CANDIDATE"
      break 2
    fi
    if expired "$wait_until"; then break; fi
    sleep 2
  done
  if expired "$deadline"; then
    die "no new email for $ADMIN_EMAIL after ${MAIL_DEADLINE_SECONDS}s (is Mailpit port-forwarded?)"
  fi
  echo "   no code yet (the resend damper); waiting ${RESEND_WAIT_SECONDS}s and asking again"
  sleep "$RESEND_WAIT_SECONDS"
done

MESSAGE="$(curl -sS "$MAILPIT_URL/api/v1/message/$MESSAGE_ID")"
CODE="$(
  printf '%s' "$MESSAGE" |
    grep -o '"Text":"[^"]*"' | head -1 |
    grep -oE '[0-9]{6}' | head -1 || true
)"
if [ -z "$CODE" ]; then die "the Mailpit message carried no login code in its text part"; fi

request POST /v1/auth/otp/verify "{\"email\":\"$ADMIN_EMAIL\",\"code\":\"$CODE\"}"
expect_status 200 "otp verify"
TOKEN="$(json_string "$BODY" accessToken)"
if [ -z "$TOKEN" ]; then die "verify answered no access token — $BODY"; fi
echo "   signed in"

STAMP="$(date +%s)"
TAG="$(printf '%s' "$STAMP" | tail -c 7)"
# The factory's calendar day, not the runner's: the services default a document
# to FACTORY_TIMEZONE's day, so between 21:00 and 24:00 UTC a UTC day asks the
# reports for the day before the one the documents were filed under.
DAY="$(TZ="${FACTORY_TIMEZONE:-Asia/Damascus}" date +%Y-%m-%d)"

say "2/9 a daily worker at 100,000 SYP, paid from today"
request POST /v1/workers \
  "{\"code\":\"W5-${TAG}\",\"fullName\":\"Smoke M5 worker\",\"payType\":\"DAILY\",\"payCurrency\":\"SYP\",\"hireDate\":\"$DAY\"}"
expect_status 201 "create the worker"
WORKER_ID="$(json_string "$BODY" workerId)"
if [ -z "$WORKER_ID" ]; then die "the worker came back without an id — $BODY"; fi
request POST "/v1/workers/$WORKER_ID/rates" \
  "{\"rate\":\"100000\",\"currency\":\"SYP\",\"effectiveFrom\":\"$DAY\"}"
expect_status 201 "add the worker's rate"

say "3/9 attendance: one present day"
request POST /v1/attendance \
  "{\"workerId\":\"$WORKER_ID\",\"workDate\":\"$DAY\",\"status\":\"PRESENT\"}"
expect_status 201 "record the attendance"

say "4/9 advance 50,000, then a 10,000 bonus and a 5,000 deduction"
request POST /v1/wage-adjustments \
  "{\"workerId\":\"$WORKER_ID\",\"kind\":\"ADVANCE\",\"amount\":\"50000\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"businessDate\":\"$DAY\",\"method\":\"CASH\"}"
expect_status 201 "record the advance"
ADVANCE_ID="$(json_string "$BODY" adjustmentId)"
if [ -z "$ADVANCE_ID" ]; then die "the advance came back without an id — $BODY"; fi
request POST /v1/wage-adjustments \
  "{\"workerId\":\"$WORKER_ID\",\"kind\":\"BONUS\",\"amount\":\"10000\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"businessDate\":\"$DAY\"}"
expect_status 201 "record the bonus"
request POST /v1/wage-adjustments \
  "{\"workerId\":\"$WORKER_ID\",\"kind\":\"DEDUCTION\",\"amount\":\"5000\",\"currency\":\"SYP\",\"fxRate\":\"1\",\"businessDate\":\"$DAY\"}"
expect_status 201 "record the deduction"

say "5/9 payroll for today: 100,000 + 10,000 − 5,000 − 50,000 = 55,000 net"
request POST /v1/payroll \
  "{\"name\":\"Smoke M5 ${TAG}\",\"startDate\":\"$DAY\",\"endDate\":\"$DAY\"}"
expect_status 201 "open the payroll period"
PERIOD_ID="$(json_string "$BODY" periodId)"
if [ -z "$PERIOD_ID" ]; then die "the payroll period came back without an id — $BODY"; fi
request POST "/v1/payroll/$PERIOD_ID/calculate" '{"fxRates":{}}'
expect_status 200 "calculate the payroll"
request GET "/v1/payroll/$PERIOD_ID"
expect_status 200 "read the calculated payroll"
# A period carries an item per active worker, and a worker with no attendance
# in it nets zero; the walk reads ITS worker's item by id, so a worker left on
# the cluster by an earlier run cannot move the numbers.
ITEM="$(object_with "$BODY" workerId "$WORKER_ID")"
ITEM_ID="$(field_of "$ITEM" itemId)"
if [ -z "$ITEM_ID" ]; then die "the payroll came back without the worker's item — $BODY"; fi
expect_number "$(field_of "$ITEM" netAmount)" 55000 "the item's net"
expect_number "$(field_of "$ITEM" advanceRecovered)" 50000 "the advance the payroll recovered"

say "6/9 approve, then pay the item — one hr.wage.paid for 55,000"
request POST "/v1/payroll/$PERIOD_ID/approve" '{}'
expect_status 200 "approve the payroll"
request POST "/v1/payroll/items/$ITEM_ID/pay" \
  "{\"method\":\"CASH\",\"businessDate\":\"$DAY\"}"
expect_status 200 "pay the payroll item"
if [ "$(json_string "$BODY" status)" != "PAID" ]; then
  die "the item is not PAID after its payment — $BODY"
fi

say "7/9 expense: 200,000 SYP of rent from the default cashbox"
request GET /v1/expense-categories
expect_status 200 "list the expense categories"
RENT_CATEGORY_ID="$(field_of "$(object_with "$BODY" code RENT)" categoryId)"
if [ -z "$RENT_CATEGORY_ID" ]; then die "the seeded RENT category is missing — $BODY"; fi

request GET /v1/accounts
expect_status 200 "list the accounts"
CASH_SYP_ID="$(field_of "$(object_with "$BODY" code CASH-SYP)" accountId)"
CASH_USD_ID="$(field_of "$(object_with "$BODY" code CASH-USD)" accountId)"
if [ -z "$CASH_SYP_ID" ] || [ -z "$CASH_USD_ID" ]; then
  die "the seeded cashboxes are missing — $BODY"
fi

request POST /v1/expenses \
  "{\"categoryId\":\"$RENT_CATEGORY_ID\",\"accountId\":\"$CASH_SYP_ID\",\"description\":\"Smoke M5 workshop rent\",\"amount\":\"200000\",\"currency\":\"SYP\",\"expenseDate\":\"$DAY\"}"
expect_status 201 "record the expense"
expect_number "$(json_string "$BODY" amountBase)" 200000 "the expense's base amount"

say "8/9 currency exchange: 100 USD at 15,000 into the SYP cashbox"
request POST /v1/transfers \
  "{\"fromAccountId\":\"$CASH_USD_ID\",\"toAccountId\":\"$CASH_SYP_ID\",\"fromAmount\":\"100\",\"fxRate\":\"15000\",\"transferDate\":\"$DAY\",\"note\":\"smoke M5 exchange\"}"
expect_status 201 "record the exchange"
expect_number "$(json_string "$BODY" fromAmount)" 100 "the exchange's USD side"
expect_number "$(json_string "$BODY" toAmount)" 1500000 "the exchange's SYP side"

say "9/9 the hand table: profit and loss, then cash flow"
poll_report "/v1/reports/profit-loss?from=$DAY&to=$DAY" netProfit -254650 \
  "the profit and loss report"
expect_number "$(json_string "$BODY" revenue)" 1000 "revenue"
expect_number "$(json_string "$BODY" returns)" 250 "returns"
expect_number "$(json_string "$BODY" costOfGoodsSold)" 400 "cost of goods sold"
expect_number "$(json_string "$BODY" grossProfit)" 350 "gross profit"
expect_number "$(json_string "$BODY" expenses)" 200000 "expenses"
expect_number "$(json_string "$BODY" wages)" 55000 "wages"
expect_number "$(json_string "$BODY" netProfit)" -254650 "net profit"

request GET "/v1/reports/cash-flow?from=$DAY&to=$DAY"
expect_status 200 "the cash flow report"
SYP_ROW="$(object_with "$BODY" code CASH-SYP)"
USD_ROW="$(object_with "$BODY" code CASH-USD)"
if [ -z "$SYP_ROW" ] || [ -z "$USD_ROW" ]; then
  die "the cash flow report is missing a cashbox — $BODY"
fi

expect_number "$(field_of "$SYP_ROW" openingBalance)" 0 "SYP opening balance"
expect_number "$(field_of "$SYP_ROW" inflow)" 1500600 "SYP inflow (600 + 1,500,000)"
expect_number "$(field_of "$SYP_ROW" outflow)" -305000 "SYP outflow (200,000 + 50,000 + 55,000)"
expect_number "$(field_of "$SYP_ROW" net)" 1195600 "SYP net"
expect_number "$(field_of "$SYP_ROW" closingBalance)" 1195600 "SYP closing balance"

expect_number "$(field_of "$USD_ROW" openingBalance)" 0 "USD opening balance"
expect_number "$(field_of "$USD_ROW" inflow)" 20 "USD inflow (the 20 USD receipt)"
expect_number "$(field_of "$USD_ROW" outflow)" -100 "USD outflow"
expect_number "$(field_of "$USD_ROW" net)" -80 "USD net"
expect_number "$(field_of "$USD_ROW" closingBalance)" -80 "USD closing balance"

expect_number "$(json_string_last "$BODY" netBase)" -304000 \
  "the period's net flow in base (the exchange cancels itself)"

printf '\n   profit and loss: revenue 1,000 · returns 250 · COGS 400 · gross 350\n'
printf '                    expenses 200,000 · wages 55,000 · net −254,650\n'
printf '   cash flow SYP: in 1,500,600 · out −305,000 · closing 1,195,600\n'
printf '   cash flow USD: in 20 · out −100 · closing −80 · netBase −304,000\n'
printf '\nPASS — M5.10 smoke: the M4 sale, the wage, the advance, the expense and\n'
printf '       the exchange, with both reports matching the table above\n'
