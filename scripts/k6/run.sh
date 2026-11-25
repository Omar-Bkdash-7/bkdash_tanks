#!/usr/bin/env bash
# M7.4 — run the load scenarios against the dev stage on kind, then prove in
# the databases that the load left the books consistent.
#
#   npm run k8s:up
#   kubectl -n bkdash port-forward svc/mailpit 8025:8025 &
#   scripts/k6/run.sh
#
# The scenarios run in the official k6 image (--network host, so `localhost` is
# the host's port-forward), one after the other: the stock race and the payments
# race each build their own world, and the OTP burst needs none. Afterwards the
# script reads PostgreSQL through `kubectl exec postgres-0 -- psql` and checks
# the invariants a report cannot show: no negative shelf, the balance equals the
# sum of the movements, the receipts add up to what the invoice says was paid.
#
# Exit codes: 0 every scenario passed its thresholds and every invariant held,
# 1 a scenario failed or an invariant broke (the output names it), 2 the stage
# was not reachable (no Gateway, no Mailpit, no docker).
#
# Overrides: GATEWAY_URL (http://127.0.0.1:8080), MAILPIT_URL
# (http://127.0.0.1:8025), NAMESPACE (bkdash), K6_IMAGE
# (grafana/k6:0.57.0), OUT_DIR (/tmp/bkdash-load), RUN_TAG, SCENARIOS.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATEWAY_URL="${GATEWAY_URL:-http://127.0.0.1:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://127.0.0.1:8025}"
NAMESPACE="${NAMESPACE:-bkdash}"
K6_IMAGE="${K6_IMAGE:-grafana/k6:0.57.0}"
OUT_DIR="${OUT_DIR:-/tmp/bkdash-load}"
RUN_TAG="${RUN_TAG:-load-$(date +%m%d-%H%M%S)}"
SCENARIOS="${SCENARIOS:-stock-race payments-race otp-limit}"

fail() { printf 'load: %s\n' "$*" >&2; exit 2; }

command -v docker >/dev/null 2>&1 || fail 'docker is not on the PATH (the scenarios run in the k6 image)'
command -v kubectl >/dev/null 2>&1 || fail 'kubectl is not on the PATH (the invariants read PostgreSQL)'

curl -fsS --max-time 5 "$GATEWAY_URL/health/ready" >/dev/null \
  || fail "the Gateway at $GATEWAY_URL is not ready (npm run k8s:up; kind publishes port 80)"

# Mailpit arrives through scripts/mailpit-forward.sh, so the probe asks the
# endpoint that wrapper has just proved, and it retries: a forward that has
# only just been opened can accept the connection and stay silent until
# kubectl has finished binding to the pod.
mailpit_ready=0
for _ in $(seq 1 15); do
  if curl -fsS --max-time 10 "$MAILPIT_URL/api/v1/messages?limit=1" >/dev/null 2>&1; then
    mailpit_ready=1
    break
  fi
  sleep 2
done
if [ "$mailpit_ready" -ne 1 ]; then
  tail -5 "${MAILPIT_FORWARD_LOG:-/tmp/mailpit-port-forward.log}" >&2 2>/dev/null || true
  fail "Mailpit at $MAILPIT_URL is not reachable (kubectl -n $NAMESPACE port-forward svc/mailpit 8025:8025)"
fi

mkdir -p "$OUT_DIR"
printf 'load run %s — image %s, out %s\n' "$RUN_TAG" "$K6_IMAGE" "$OUT_DIR"

# ---------------------------------------------------------------------------
# The scenarios
# ---------------------------------------------------------------------------

failed=0
declare -a ran=()
for scenario in $SCENARIOS; do
  printf '\n=== %s ===\n' "$scenario"
  set +e
  # The image runs k6 as an unprivileged user of its own, while OUT_DIR belongs
  # to whoever started this script: pass that identity in, or the summary
  # export cannot be written and the report shows no p95.
  docker run --rm --network host --user "$(id -u):$(id -g)" \
    -v "$SCRIPT_DIR:/scripts:ro" \
    -v "$OUT_DIR:/out" \
    -e BASE_URL="$GATEWAY_URL" \
    -e MAILPIT_URL="$MAILPIT_URL" \
    -e RUN_TAG="$RUN_TAG" \
    "$K6_IMAGE" run "/scripts/$scenario.js" --summary-export="/out/$scenario.json"
  status=$?
  set -e
  ran+=("$scenario:$status")
  [ "$status" -eq 0 ] || failed=1
done

# ---------------------------------------------------------------------------
# The invariants: what the databases say, not what k6 said
# ---------------------------------------------------------------------------

psql() {
  kubectl -n "$NAMESPACE" exec postgres-0 -- \
    psql -U postgres -d "$1" -tAc "$2" | tr -d '\r'
}

printf '\n=== invariants ===\n'
invariant_failed=0

check_stock() {
  # sku|on_hand|sum(movements) for the item the stock race created. The sku is
  # exact: both scenarios run under one RUN_TAG, and a wildcard would also
  # match the payments race's item and report on it instead.
  local rows
  rows="$(psql bkdash_inventory "SELECT i.sku || '|' || b.on_hand::text || '|' ||
      coalesce((SELECT sum(m.quantity) FROM stock_movements m WHERE m.item_id = i.id), 0)::text
    FROM stock_balances b JOIN items i ON i.id = b.item_id
    WHERE i.sku = 'LOAD-${RUN_TAG}-PRD'")"
  if [ -z "$rows" ]; then
    printf '  FAIL  stock: no balance row for LOAD-%s-PRD (the race did not run)\n' "$RUN_TAG"
    invariant_failed=1
    return
  fi
  while IFS='|' read -r sku on_hand moved; do
    [ -n "$sku" ] || continue
    if awk -v a="$on_hand" 'BEGIN { exit !(a < 0) }'; then
      printf '  FAIL  stock: %s is negative (%s)\n' "$sku" "$on_hand"
      invariant_failed=1
    elif ! awk -v a="$on_hand" -v b="$moved" 'BEGIN { exit !(a - b < 0.0001 && b - a < 0.0001) }'; then
      printf '  FAIL  stock: %s on hand %s but the movements sum to %s\n' "$sku" "$on_hand" "$moved"
      invariant_failed=1
    else
      printf '  ok    stock: %s on hand %s, movements %s\n' "$sku" "$on_hand" "$moved"
    fi
  done <<< "$rows"
}

check_payments() {
  local customer row count paid allocated invoice
  # The payments race names its customer CP-… so it can run in the same pass
  # as the stock race, which owns LC-… (see scripts/k6/lib/api.js).
  customer="$(psql bkdash_sales "SELECT id FROM customers WHERE code = 'CP-${RUN_TAG}'")"
  if [ -z "$customer" ]; then
    printf '  FAIL  payments: no customer CP-%s (the race did not run)\n' "$RUN_TAG"
    invariant_failed=1
    return
  fi
  row="$(psql bkdash_sales "SELECT count(*) || '|' || coalesce(sum(settle_amount), 0)
    FROM payments WHERE customer_id = '$customer' AND status = 'CONFIRMED'")"
  count="${row%%|*}"
  paid="${row##*|}"
  allocated="$(psql bkdash_sales "SELECT coalesce(sum(a.amount), 0) FROM payment_allocations a
    JOIN payments p ON p.id = a.payment_id
    WHERE p.customer_id = '$customer' AND a.voided_at IS NULL")"
  invoice="$(psql bkdash_sales "SELECT coalesce(sum(total), 0) || '|' || string_agg(DISTINCT payment_status::text, ',')
    FROM invoices WHERE customer_id = '$customer' AND status = 'CONFIRMED'")"

  printf '  payments %s · paid %s · allocated %s · invoice %s\n' \
    "$count" "$paid" "$allocated" "${invoice/|/ /}"
  if ! awk -v a="$paid" -v b="$allocated" 'BEGIN { exit !(a - b < 0.01 && b - a < 0.01) }'; then
    printf '  FAIL  payments: receipts %s do not equal the allocations %s\n' "$paid" "$allocated"
    invariant_failed=1
  else
    printf '  ok    payments: receipts equal the allocations\n'
  fi
  if ! awk -v a="$allocated" -v b="${invoice%%|*}" 'BEGIN { exit !(a - b < 0.01 && b - a < 0.01) }'; then
    printf '  FAIL  payments: allocations %s do not equal the invoice total %s\n' \
      "$allocated" "${invoice%%|*}"
    invariant_failed=1
  else
    printf '  ok    payments: the invoice is settled in full\n'
  fi
}

case " $SCENARIOS " in
  *" stock-race "*) check_stock ;;
esac
case " $SCENARIOS " in
  *" payments-race "*) check_payments ;;
esac

# ---------------------------------------------------------------------------
# The report
# ---------------------------------------------------------------------------

p95_of() {
  local file="$OUT_DIR/$1.json"
  [ -f "$file" ] || { printf '—'; return; }
  if command -v node >/dev/null 2>&1; then
    node -e '
      const summary = require(process.argv[1]);
      const value = summary.metrics?.http_req_duration?.values?.["p(95)"];
      process.stdout.write(value === undefined ? "—" : `${Math.round(value)} ms`);
    ' "$file" 2>/dev/null || printf '—'
  else
    printf '—'
  fi
}

printf '\n=== report ===\n'
printf '%-14s %-8s %-10s\n' 'scenario' 'result' 'p95'
for entry in "${ran[@]}"; do
  name="${entry%:*}"
  status="${entry##*:}"
  result='pass'
  [ "$status" -eq 0 ] || result='FAIL'
  printf '%-14s %-8s %-10s\n' "$name" "$result" "$(p95_of "$name")"
done

if [ "$failed" -ne 0 ] || [ "$invariant_failed" -ne 0 ]; then
  printf '\nFAIL — a scenario threshold or an invariant broke (%s)\n' "$RUN_TAG"
  exit 1
fi
printf '\nPASS — every scenario met its thresholds and every invariant held (%s)\n' "$RUN_TAG"
