/**
 * M7.4 — OTP login under rate limiting (the login flow of 01-foundation.md,
 * measured rather than asserted by a walk).
 *
 * Fourteen login-code requests for one address fire at once. The Gateway's OTP
 * throttler (10 per IP per minute) accepts ten and answers 429 for the rest;
 * after the window the budget is back. The address is a throwaway on purpose:
 * the seeded admin's own budget is what the smoke walks spend.
 *
 *   docker run --rm --network host -v "$PWD/scripts/k6:/scripts:ro" \
 *     -e RUN_TAG=load-3 grafana/k6:0.57.0 run /scripts/otp-limit.js
 *
 * Overrides: OTP_LIMIT (10, GATEWAY_RATE_LIMIT_OTP), BURST (14), RECOVERY_WAIT
 * (62, one second past the 60 s window), BASE_URL.
 *
 * No token and no fixtures: this is the anonymous edge of the Gateway.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, RUN_TAG, jsonOf, post } from './lib/api.js';

const OTP_LIMIT = Number(__ENV.OTP_LIMIT || 10);
const BURST = Number(__ENV.BURST || OTP_LIMIT + 4);
const RECOVERY_WAIT = Number(__ENV.RECOVERY_WAIT || 62);
const EMAIL = `load-${RUN_TAG}@bkdash.local`;

export const options = {
  scenarios: {
    burst: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '4m',
    },
  },
  thresholds: {
    checks: ['rate==1'],
    http_req_duration: ['p(95)<1500'],
    otp_accepted: [`count==${OTP_LIMIT}`],
    otp_throttled: [`count>=${BURST - OTP_LIMIT}`],
  },
};

const accepted = new Counter('otp_accepted');
const throttled = new Counter('otp_throttled');

export default function () {
  const requests = [];
  for (let index = 0; index < BURST; index += 1) {
    requests.push({
      method: 'POST',
      url: `${BASE_URL}/v1/auth/otp/request`,
      body: JSON.stringify({ email: EMAIL }),
      params: {
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        tags: { name: '/v1/auth/otp/request' },
      },
    });
  }

  const responses = http.batch(requests);
  const good = responses.filter((response) => response.status === 202 || response.status === 200);
  const limited = responses.filter((response) => response.status === 429);

  check(responses, {
    'every request answered 202 or 429': () => good.length + limited.length === responses.length,
    'no login request was a server error': () => responses.every((response) => response.status < 500),
    [`the budget allowed ${OTP_LIMIT} and throttled the rest`]: () =>
      good.length === OTP_LIMIT && limited.length === BURST - OTP_LIMIT,
    'a throttled answer explains itself': () =>
      limited.every((response) => String(jsonOf(response)?.message ?? '').length > 0),
  });

  accepted.add(good.length);
  throttled.add(limited.length);

  // One second past the window: the same address may ask again.
  sleep(RECOVERY_WAIT);
  const recovered = post('/v1/auth/otp/request', { email: EMAIL });
  check(recovered, {
    'the budget is back after the window': (response) =>
      response.status === 202 || response.status === 200,
    'the recovery request was not a server error': (response) => response.status < 500,
  });

  console.log(
    `otp limit: ${good.length} accepted, ${limited.length} throttled of ${BURST}, ` +
      `recovery answered ${recovered.status} (${RUN_TAG})`,
  );
}
