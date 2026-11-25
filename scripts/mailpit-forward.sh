#!/usr/bin/env bash
#
# scripts/mailpit-forward.sh — the Mailpit port-forward a walk reads its login
# codes through, opened for exactly one command.
#
#   scripts/mailpit-forward.sh scripts/smoke-m4.sh
#
# Mailpit is not published by the cluster, so every walk reads its login codes
# through `kubectl -n bkdash port-forward svc/mailpit 8025:8025` — a forward
# that has to be started, waited for and stopped around the walk it serves. The
# smoke scripts' headers ask for this command rather than for those three
# steps, and CI needs it for four separate walk steps whose forwards do not
# outlive them, so the setup and the teardown live here once: start the
# forward, wait until Mailpit answers, run the command with the forward in
# place, and kill it on every exit path. Each step is then re-runnable on its
# own with the command it printed.
#
# The forward's own output is kept in a log (MAILPIT_FORWARD_LOG) because
# `kubectl port-forward` reports an address already in use there, not on the
# command that failed.
set -euo pipefail

NAMESPACE="${BKDASH_NAMESPACE:-bkdash}"
SERVICE="${MAILPIT_SERVICE:-svc/mailpit}"
PORT="${MAILPIT_PORT:-8025}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:$PORT}"
READY_TIMEOUT_SECONDS="${MAILPIT_FORWARD_TIMEOUT_SECONDS:-30}"
FORWARD_LOG="${MAILPIT_FORWARD_LOG:-/tmp/mailpit-port-forward.log}"

if [ "$#" -eq 0 ]; then
  printf 'usage: %s <command> [args...]\n' "$0" >&2
  exit 2
fi

kubectl -n "$NAMESPACE" port-forward "$SERVICE" "$PORT:$PORT" \
  >"$FORWARD_LOG" 2>&1 &
forward=$!
trap 'kill "$forward" 2>/dev/null || true' EXIT

for _ in $(seq 1 "$READY_TIMEOUT_SECONDS"); do
  if curl -fsS "$MAILPIT_URL/api/v1/messages?limit=1" >/dev/null; then
    break
  fi
  sleep 1
done

# The loop cannot tell "answered a moment ago" from "never answered": ask once
# more, after the last wait, and report the forward's own log when it is down.
if ! curl -fsS "$MAILPIT_URL/api/v1/messages?limit=1" >/dev/null; then
  printf 'FAIL — Mailpit did not answer on %s within %ss.\n' \
    "$MAILPIT_URL" "$READY_TIMEOUT_SECONDS" >&2
  cat "$FORWARD_LOG" >&2 || true
  exit 1
fi

"$@"
