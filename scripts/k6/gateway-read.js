// M6.2 verification — a gateway rollout must not lose a read request.
//
// Drives a public read route (the OpenAPI document, no auth and no database)
// while `kubectl rollout restart deployment/gateway` replaces the pods. With
// maxUnavailable 0 and the preStop of the base patch, every request answers
// 200; any 5xx is a real interruption and fails the threshold.
//
//   kubectl port-forward -n bkdash svc/gateway 8080:80
//   k6 run scripts/k6/gateway-read.js
//   # in another shell, during the run:
//   kubectl -n bkdash rollout restart deployment/gateway
//
// Overrides: BASE_URL (default http://localhost:8080), RATE (requests per
// second, default 20), DURATION (default 90s — long enough for a rollout).
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

export const options = {
  scenarios: {
    reads: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE || 20),
      timeUnit: '1s',
      duration: __ENV.DURATION || '90s',
      preAllocatedVUs: 20,
      maxVUs: 60,
    },
  },
  thresholds: {
    // Zero failures of ANY kind: a refused connection counts too.
    http_req_failed: ['rate==0'],
    checks: ['rate==1'],
  },
};

export default function () {
  const response = http.get(`${BASE_URL}/docs-json`);
  check(response, {
    'read answers 200': (r) => r.status === 200,
    'read has no server error': (r) => r.status < 500,
  });
}
