/**
 * M7.4 — parallel invoice confirmations on limited stock (flow 1 of
 * 13-flows.md).
 *
 * Six invoices of one unit each confirm at the same moment against a shelf of
 * three. The saga, not the client, decides: inventory locks the balances, so
 * exactly three invoices must end CONFIRMED and three REJECTED for want of
 * stock — never four sold from three on hand, and never a negative balance.
 * The runner then reads the databases and checks that the balance equals the
 * sum of the movements.
 *
 *   kubectl port-forward -n bkdash svc/mailpit 8025:8025 &
 *   docker run --rm --network host -v "$PWD/scripts/k6:/scripts:ro" \
 *     -e RUN_TAG=load-1 grafana/k6:0.57.0 run /scripts/stock-race.js
 *
 * Overrides: STOCK (3), INVOICES (6), BASE_URL, MAILPIT_URL, ADMIN_EMAIL.
 *
 * Request budget: the Gateway's general limit is 60 per user per minute, and
 * every scenario here is one user. The whole run stays under it (fixtures ~10,
 * the race 6, the polling ~12), so the numbers measure the platform rather than
 * the throttler — scripts/chaos.mjs keeps its own budget for the same reason.
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import {
  BASE_URL,
  RUN_TAG,
  draftInvoice,
  headers,
  invoiceStatus,
  prepareSale,
  signIn,
  waitInvoice,
} from './lib/api.js';

const STOCK = Number(__ENV.STOCK || 3);
const INVOICES = Number(__ENV.INVOICES || 6);

export const options = {
  // setup() signs in, and the login mail can be held back by Mailpit's 60 s
  // resend damper when a smoke walk has just asked for a code: k6's default
  // 60 s setup deadline would kill the run while it is still waiting.
  setupTimeout: '6m',
  scenarios: {
    race: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      // Fixtures, the burst, and the saga settling.
      maxDuration: '4m',
    },
  },
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<2000'],
    stock_confirmed: [`count==${STOCK}`],
    stock_rejected: [`count==${INVOICES - STOCK}`],
  },
};

const confirmedInvoices = new Counter('stock_confirmed');
const rejectedInvoices = new Counter('stock_rejected');

export function setup() {
  const token = signIn();
  const { itemId, customerId } = prepareSale(token, { stock: STOCK });
  const invoices = [];
  for (let index = 0; index < INVOICES; index += 1) {
    invoices.push(draftInvoice(token, customerId, itemId, 1));
  }
  console.log(
    `stock race: ${INVOICES} invoices of one unit drafted against ${STOCK} on hand (${RUN_TAG})`,
  );
  return { token, invoices };
}

export default function (data) {
  const { token, invoices } = data;

  // One batch: k6 sends these concurrently, which is the race.
  const responses = http.batch(
    invoices.map((invoiceId) => ({
      method: 'POST',
      url: `${BASE_URL}/v1/invoices/${invoiceId}/confirm`,
      body: JSON.stringify({}),
      params: {
        headers: headers(token, `${RUN_TAG}-inv-${invoiceId}`),
        tags: { name: '/v1/invoices/:id/confirm' },
        // A 409 is an answer here, not a failure: k6 counts every non-2xx as a
        // failed request unless the route declares what it expects.
        responseCallback: http.expectedStatuses(200, 201, 409),
      },
    })),
  );

  const accepted = responses.filter((response) => response.status === 200).length;
  const clashes = responses.filter((response) => response.status === 409).length;

  check(responses, {
    'every confirmation was accepted (200) or refused as a state clash (409)': () =>
      accepted + clashes === responses.length,
    'no confirmation was a server error': () => responses.every((response) => response.status < 500),
  });

  // The saga answers asynchronously: inventory decides, sales finalises.
  const settled = invoices.map((invoiceId) => waitInvoice(invoiceId, token, 60000)).filter(Boolean);
  const confirmed = settled.filter((document) => invoiceStatus(document) === 'CONFIRMED').length;
  const rejected = settled.filter((document) => invoiceStatus(document) === 'REJECTED').length;

  confirmedInvoices.add(confirmed);
  rejectedInvoices.add(rejected);

  check({ settled: settled.length, confirmed, rejected }, {
    [`all ${INVOICES} invoices settled`]: (result) => result.settled === INVOICES,
    [`exactly ${STOCK} invoices sold the shelf out`]: (result) => result.confirmed === STOCK,
    [`the other ${INVOICES - STOCK} were rejected for want of stock`]: (result) =>
      result.rejected === INVOICES - STOCK,
  });

  console.log(
    `stock race: ${confirmed} confirmed, ${rejected} rejected, ` +
      `${settled.length} of ${INVOICES} settled (${RUN_TAG})`,
  );
}
