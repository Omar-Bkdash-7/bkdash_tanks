/**
 * M7.4 — simultaneous payments for one customer (flow 4 of 13-flows.md).
 *
 * One invoice of 400 SYP and four receipts of 100 SYP, each sent twice with the
 * same Idempotency-Key at the same moment: eight requests, four payments. The
 * duplicate is the point — a retried request may not take the money twice —
 * and so is the allocation: after the burst the invoice is PAID for exactly its
 * total and the allocations add up to the receipts.
 *
 *   docker run --rm --network host -v "$PWD/scripts/k6:/scripts:ro" \
 *     -e RUN_TAG=load-2 grafana/k6:0.57.0 run /scripts/payments-race.js
 *
 * Overrides: PAYMENTS (4), UNIT_PRICE (200), UNITS (2), BASE_URL, MAILPIT_URL,
 * ADMIN_EMAIL. The invoice total is UNITS × UNIT_PRICE and must stay equal to
 * PAYMENTS × 100.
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
  jsonOf,
  mustOk,
  post,
  prepareSale,
  signIn,
  uuidOf,
  valueOf,
  waitInvoice,
  waitPaymentStatus,
} from './lib/api.js';

const PAYMENTS = Number(__ENV.PAYMENTS || 4);
const UNIT_PRICE = String(__ENV.UNIT_PRICE || '200');
const UNITS = Number(__ENV.UNITS || 2);
const TICKET = '100';

export const options = {
  // setup() signs in (see stock-race.js): the resend damper can hold the code
  // back for a minute, which k6's default deadline would not survive.
  setupTimeout: '6m',
  scenarios: {
    race: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 1,
      maxDuration: '4m',
    },
  },
  thresholds: {
    checks: ['rate==1'],
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<2000'],
    payments_recorded: [`count==${PAYMENTS}`],
  },
};

const recorded = new Counter('payments_recorded');

export function setup() {
  const token = signIn();
  const { itemId, customerId } = prepareSale(token, {
    stock: UNITS,
    unitPrice: UNIT_PRICE,
    // The stock race runs in the same pass under the same RUN_TAG, so this
    // world needs its own codes (run.sh reads the customer back by CP-…).
    sku: `LOAD-${RUN_TAG}-PAY`,
    priceListCode: `PP-${RUN_TAG}`,
    customerCode: `CP-${RUN_TAG}`,
  });
  const invoiceId = draftInvoice(token, customerId, itemId, UNITS);
  mustOk(
    post(`/v1/invoices/${invoiceId}/confirm`, {}, token, `${RUN_TAG}-pay-invoice`),
    'confirming the invoice to be paid',
  );
  const settled = waitInvoice(invoiceId, token, 90000);
  if (invoiceStatus(settled) !== 'CONFIRMED') {
    throw new Error(`the invoice to be paid settled as ${invoiceStatus(settled)}, not CONFIRMED`);
  }
  console.log(
    `payments race: ${PAYMENTS} receipts of ${TICKET} against one invoice (${RUN_TAG})`,
  );
  return { token, invoiceId, customerId };
}

export default function (data) {
  const { token, invoiceId, customerId } = data;

  // Four keys, each fired twice — concurrent duplicate, the hard case.
  const requests = [];
  for (let index = 0; index < PAYMENTS; index += 1) {
    const key = `${RUN_TAG}-pay-${index}`;
    for (let copy = 0; copy < 2; copy += 1) {
      requests.push({
        method: 'POST',
        url: `${BASE_URL}/v1/payments`,
        body: JSON.stringify({
          customerId,
          tenderCurrency: 'SYP',
          tenderAmount: TICKET,
          fxRate: '1',
          settleCurrency: 'SYP',
          settleAmount: TICKET,
          method: 'CASH',
          reference: invoiceId,
        }),
        params: {
          headers: headers(token, key),
          tags: { name: '/v1/payments' },
          // A refused duplicate (409 request_in_progress / 422) is an answer
          // this race asserts on; without it k6 books it as a failed request.
          responseCallback: http.expectedStatuses(200, 201, 409, 422),
        },
      });
    }
  }

  const responses = http.batch(requests);
  const ids = new Set();
  let clashes = 0;
  for (const response of responses) {
    const paymentId = uuidOf(jsonOf(response), 'paymentId', 'id');
    if (paymentId) ids.add(paymentId);
    else if (response.status === 409 || response.status === 422) clashes += 1;
  }

  check(responses, {
    'no receipt was a server error': () => responses.every((response) => response.status < 500),
    'every receipt was recorded, replayed or refused': () =>
      responses.every(
        (response) =>
          response.status === 201 ||
          response.status === 200 ||
          response.status === 409 ||
          response.status === 422,
      ),
  });

  recorded.add(ids.size);
  check({ recorded: ids.size, clashes }, {
    [`the eight requests created exactly ${PAYMENTS} payments`]: (result) =>
      result.recorded === PAYMENTS,
  });

  const paid = waitPaymentStatus(invoiceId, token, 'PAID');
  const paidAmount = Number(valueOf(paid, 'paidAmount') ?? Number.NaN);
  const expected = PAYMENTS * Number(TICKET);

  check({ status: valueOf(paid, 'paymentStatus'), paidAmount, expected }, {
    'the invoice is PAID after the burst': (result) => result.status === 'PAID',
    [`it was paid exactly ${expected}`]: (result) => Math.abs(result.paidAmount - result.expected) < 0.01,
  });

  console.log(
    `payments race: ${ids.size} payments recorded, ${clashes} duplicates refused, ` +
      `invoice paidAmount ${Number.isFinite(paidAmount) ? paidAmount : '?'} (${RUN_TAG})`,
  );
}
