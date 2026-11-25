#!/usr/bin/env bash
#
# scripts/smoke-m1.sh — the M1.10 acceptance walk (docs/tasks/m1.md):
#
#   register → request an OTP → read the code from Mailpit → verify → /me
#   → refresh → logout → the same refresh token is refused.
#
# Everything is HTTP against the compose stack the task starts, where Mailpit
# publishes 8025 itself:
#
#   docker compose --profile apps up -d
#   scripts/smoke-m1.sh
#
# On kind (`npm run k8s:up`) Mailpit is not published, so the code is read over
# a port-forward and the wrapper opens it:
#
#   npm run k8s:up
#   bash scripts/mailpit-forward.sh scripts/smoke-m1.sh
#
# The REAL services answer (auth, notification and the gateway from their
# images) — the code genuinely travels auth → ephemeral command →
# notification → SMTP → Mailpit, and back through the Mailpit API.
#
# No jq is assumed: the gateway's bodies are its own flat JSON, so one grep
# pair reads out the two strings the flow needs. Every step asserts its
# status and the script exits non-zero on the first surprise, so `&&` chains
# and CI steps stay honest.
set -euo pipefail

GATEWAY_URL="${GATEWAY_URL:-http://localhost:8080}"
MAILPIT_URL="${MAILPIT_URL:-http://localhost:8025}"
READY_TIMEOUT_SECONDS="${READY_TIMEOUT_SECONDS:-120}"
MAIL_TIMEOUT_SECONDS="${MAIL_TIMEOUT_SECONDS:-60}"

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

# json_string <body> <key> — the string value of a flat JSON key, or nothing.
json_string() {
  printf '%s' "$1" |
    grep -o "\"$2\":\"[^\"]*\"" |
    head -1 |
    cut -d'"' -f4 || true
}

# request <method> <path> [json] — sets STATUS/BODY; sends the bearer token
# whenever one is held.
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

say "1/8 wait for the gateway (/health/ready)"
deadline=$(($(date +%s) + READY_TIMEOUT_SECONDS))
until curl -fsS "$GATEWAY_URL/health/ready" >/dev/null 2>&1; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    die "the gateway did not become ready within ${READY_TIMEOUT_SECONDS}s"
  fi
  sleep 2
done
echo "   ready"

# A unique identity per run: the auth damper counts per email and per phone,
# and repeated smoke runs must not trip it.
STAMP="$(date +%s)"
EMAIL="smoke-${STAMP}@example.com"
PHONE="+96477${STAMP: -8}"

say "2/8 register $EMAIL"
request POST /v1/auth/register \
  "{\"email\":\"$EMAIL\",\"phone\":\"$PHONE\",\"fullName\":\"Smoke Test\",\"locale\":\"en\"}"
expect_status 201 "register"
USER_ID="$(json_string "$BODY" userId)"
if [ -z "$USER_ID" ]; then die "register answered no userId — $BODY"; fi
echo "   userId=$USER_ID (CUSTOMER, PENDING until the first OTP)"

say "3/8 request the login code"
request POST /v1/auth/otp/request "{\"email\":\"$EMAIL\"}"
expect_status 202 "otp request"
if [ "$BODY" != '{"ok":true}' ]; then die "otp request answered $BODY"; fi
echo "   accepted (the response reveals nothing about the account)"

say "4/8 read the code from Mailpit"
echo "   waiting for the email to $EMAIL"
deadline=$(($(date +%s) + MAIL_TIMEOUT_SECONDS))
MESSAGE_ID=""
while :; do
  # Mailpit search syntax: to:<address>; only matching messages come back.
  MESSAGE_ID="$(
    curl -sS "$MAILPIT_URL/api/v1/search?query=to%3A${EMAIL}" |
      grep -o '"ID":"[^"]*"' | head -1 | cut -d'"' -f4 || true
  )"
  if [ -n "$MESSAGE_ID" ]; then break; fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    die "no email for $EMAIL within ${MAIL_TIMEOUT_SECONDS}s (is notification healthy?)"
  fi
  sleep 2
done
CODE="$(
  curl -sS "$MAILPIT_URL/api/v1/message/$MESSAGE_ID" |
    grep -oE 'code is: *[0-9]{4,10}' | grep -oE '[0-9]{4,10}' | head -1 || true
)"
if [ -z "$CODE" ]; then die "the Mailpit message carried no login code"; fi
echo "   code read (${#CODE} digits)"

say "5/8 verify the code"
request POST /v1/auth/otp/verify "{\"email\":\"$EMAIL\",\"code\":\"$CODE\"}"
expect_status 200 "otp verify"
ACCESS_TOKEN="$(json_string "$BODY" accessToken)"
REFRESH_TOKEN="$(json_string "$BODY" refreshToken)"
if [ -z "$ACCESS_TOKEN" ]; then die "verify answered no access token — $BODY"; fi
if [ -z "$REFRESH_TOKEN" ]; then die "verify answered no refresh token — $BODY"; fi
echo "   session opened (Bearer access token + refresh family)"

say "6/8 /me answers the verified identity"
TOKEN="$ACCESS_TOKEN"
request GET /v1/auth/me
expect_status 200 "/me"
if [ "$(json_string "$BODY" sub)" != "$USER_ID" ]; then
  die "/me answered another subject — $BODY"
fi
echo "   sub matches the registered user; role and permissions come from the token"

say "7/8 refresh rotates the session"
request POST /v1/auth/refresh "{\"refreshToken\":\"$REFRESH_TOKEN\"}"
expect_status 200 "refresh"
ROTATED_REFRESH_TOKEN="$(json_string "$BODY" refreshToken)"
if [ -z "$ROTATED_REFRESH_TOKEN" ]; then die "refresh answered no refresh token"; fi
if [ "$ROTATED_REFRESH_TOKEN" = "$REFRESH_TOKEN" ]; then
  die "refresh did not rotate the refresh token"
fi
REFRESH_TOKEN="$ROTATED_REFRESH_TOKEN"
echo "   a new pair; the presented token is dead (session rule 5)"

say "8/8 logout, then the same refresh token must fail"
request POST /v1/auth/logout "{\"refreshToken\":\"$REFRESH_TOKEN\"}"
expect_status 200 "logout"
request POST /v1/auth/refresh "{\"refreshToken\":\"$REFRESH_TOKEN\"}"
expect_status 401 "refresh after logout"
echo "   the dead session was refused"

printf '\nPASS — M1.10 smoke: register → OTP (Mailpit) → verify → /me → refresh → logout → refresh refused\n'
