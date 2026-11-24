#!/usr/bin/env bash
# M6.9 acceptance, second half: one queue grows while its consumer is stopped
# and shrinks once it is back.
#
# The OTP command is the cheapest deterministic producer on the platform:
#
#   POST /v1/auth/otp/request  ->  auth publishes notification.otp.send
#
# `notification.otp.send` is an ephemeral command (default exchange, routing
# key = queue name, per-message TTL = the code lifetime), so it is read before
# it expires, not persisted. The queue itself is durable and asserted by the
# notification consumer, and that is what makes the pile-up visible while the
# consumer is down.
#
# The queue name matters: `notification.auth` does not exist. Watching it
# returns an empty vector forever and looks like "the metric is broken".
#
# The replica count is restored on every exit path, so a failed run never
# leaves notification scaled to zero.
#
# Usage:
#   scripts/verify-m6.9-queue.sh
#
# Environment:
#   BKDASH_NAMESPACE   bkdash
#   BKDASH_GATEWAY     http://127.0.0.1:8080
#   BKDASH_PROMETHEUS  unset -> port-forward svc/prometheus to 19090
#   BKDASH_OTP_REQUESTS, BKDASH_OTP_INTERVAL   six requests, seven seconds apart

set -euo pipefail

namespace=${BKDASH_NAMESPACE:-bkdash}
gateway=${BKDASH_GATEWAY:-http://127.0.0.1:8080}
queue=${BKDASH_QUEUE:-notification.otp.send}
requests=${BKDASH_OTP_REQUESTS:-6}
interval=${BKDASH_OTP_INTERVAL:-7}
email=${BKDASH_OTP_EMAIL:-admin@bkdash.local}
deployment=notification

prometheus=${BKDASH_PROMETHEUS:-}
forward_pid=
original=

cleanup() {
  if [ -n "$original" ]; then
    kubectl -n "$namespace" scale "deploy/$deployment" --replicas="$original" >/dev/null 2>&1 || true
  fi
  if [ -n "$forward_pid" ]; then
    kill "$forward_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

# queue depth as a plain number; a queue that does not exist yet reads 0
depth() {
  python3 - "$prometheus" "$1" <<'PY'
import json, sys, urllib.parse, urllib.request

base, expression = sys.argv[1], sys.argv[2]
url = f"{base}/api/v1/query?query={urllib.parse.quote(expression)}"
with urllib.request.urlopen(url, timeout=10) as response:
    payload = json.load(response)
if payload.get("status") != "success":
    raise SystemExit(f"prometheus answered {payload}")
result = payload["data"]["result"]
print(int(float(result[0]["value"][1])) if result else 0)
PY
}

pods() {
  kubectl -n "$namespace" get pods -l "app.kubernetes.io/name=$deployment" \
    --no-headers 2>/dev/null | wc -l | tr -d ' '
}

wait_for_pods() {
  local want=$1 tries=$2
  for _ in $(seq 1 "$tries"); do
    if [ "$(pods)" -eq "$want" ]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

original=$(kubectl -n "$namespace" get "deploy/$deployment" -o jsonpath='{.spec.replicas}')
if [ "$original" = "0" ]; then
  echo "FAIL  $deployment is already scaled to 0; scale it up before this check" >&2
  exit 1
fi

if [ -z "$prometheus" ]; then
  prometheus=http://127.0.0.1:19090
  kubectl -n "$namespace" port-forward svc/prometheus 19090:9090 \
    >/tmp/bkdash-m6.9-prometheus.log 2>&1 &
  forward_pid=$!
  sleep 5
fi

echo "== baseline"
before=$(depth "sum(rabbitmq_queue_messages{queue=\"$queue\"})")
echo "   queue $queue: $before message(s)"

echo "== stopping $deployment ($original replica(s))"
kubectl -n "$namespace" scale "deploy/$deployment" --replicas=0
if ! wait_for_pods 0 60; then
  echo "FAIL  $deployment still has a pod after 120s" >&2
  exit 1
fi

echo "== sending $requests OTP request(s), $interval s apart"
codes=()
for _ in $(seq 1 "$requests"); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
    -X POST -H 'content-type: application/json' \
    -d "{\"email\":\"$email\"}" "$gateway/v1/auth/otp/request")
  codes+=("$code")
  sleep "$interval"
done
echo "   HTTP ${codes[*]}"
accepted=0
for code in "${codes[@]}"; do
  case "$code" in 2*) accepted=$((accepted + 1));; esac
done
if [ "$accepted" -eq 0 ]; then
  echo "FAIL  no request was accepted; is the gateway up and auth reachable?" >&2
  exit 1
fi

echo "== waiting for the queue to grow"
peak=0
for _ in $(seq 1 10); do
  peak=$(depth "sum(rabbitmq_queue_messages{queue=\"$queue\"})")
  if [ "$peak" -gt "$before" ]; then
    break
  fi
  sleep 6
done
echo "   peak: $peak message(s)"

echo "== restarting $deployment"
kubectl -n "$namespace" scale "deploy/$deployment" --replicas="$original"
kubectl -n "$namespace" rollout status "deploy/$deployment" --timeout=180s

echo "== waiting for the queue to drain"
after=$peak
for _ in $(seq 1 15); do
  after=$(depth "sum(rabbitmq_queue_messages{queue=\"$queue\"})")
  if [ "$after" -eq 0 ]; then
    break
  fi
  sleep 4
done
echo "   after: $after message(s)"

if [ "$peak" -le "$before" ]; then
  echo "FAIL  the queue did not grow while $deployment was stopped" >&2
  exit 1
fi
if [ "$after" -ne 0 ]; then
  echo "FAIL  the queue did not drain after $deployment restarted" >&2
  exit 1
fi

echo "PASS  $queue grew from $before to $peak and drained to 0"
echo "      dashboard: kubectl -n $namespace port-forward svc/grafana 3000:3000"
