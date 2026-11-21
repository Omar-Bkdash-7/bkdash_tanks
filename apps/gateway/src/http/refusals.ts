import {
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

/**
 * The one place a service refusal becomes an HTTP status (M2.11). The
 * services answer `{ ok: false, reason }`; the mapping is deliberately
 * boring: a missing row is 404, a state/version/duplicate clash is 409, and
 * every other business refusal (invalid money, unknown item, insufficient
 * stock) is 422 — the body was syntactically fine, the request is not
 * acceptable as made.
 */
const CONFLICT = new Set([
  'duplicate_sku',
  'duplicate_barcode',
  'duplicate_code',
  'duplicate_item',
  'version_conflict',
  'sku_immutable',
  'unit_immutable',
  'not_draft',
  'not_confirmed',
  'not_failed',
  'already_voided',
  'payments_allocated',
  'already_opened',
  'entries_exist',
  'key_conflict',
  'request_in_progress',
  // hr (M5.4): a duplicate day, a period that is not DRAFT any more, an
  // advance or a wage already settled, and pay periods that overlap.
  'duplicate_record',
  'duplicate_period',
  // finance (M5.6): a second default for one currency, different code.
  'duplicate_default',
  'not_calculated',
  'not_approved',
  'already_paid',
  'already_applied',
  'already_cancelled',
  // An advance a payroll already recovered part of cannot be voided.
  'partially_recovered',
]);

const UNPROCESSABLE = new Set([
  'unknown_unit',
  'unknown_category',
  'unknown_item',
  'invalid_currency',
  'invalid_line',
  'invalid_amount',
  'invalid_fx_rate',
  'invalid_allocation',
  'allocation_exceeds_outstanding',
  'allocation_exceeds_payment',
  'invalid_movement',
  'insufficient_stock',
  'nothing_to_restock',
  // hr (M5.4): a request that is well-formed but not acceptable.
  'unknown_worker',
  'missing_rate',
  'missing_fx_rate',
  'invalid_range',
  'invalid_period',
]);

export function throwRefusal(reason: string, message?: string): never {
  const text = message ?? reason.replaceAll('_', ' ');
  if (reason === 'not_found' || reason === 'supplier_not_found') {
    throw new NotFoundException(text);
  }
  if (CONFLICT.has(reason)) {
    throw new ConflictException(text);
  }
  if (UNPROCESSABLE.has(reason)) {
    throw new UnprocessableEntityException(text);
  }
  // An unmapped reason is still a refusal, never a 500: 422 keeps the caller
  // from retrying a request the service will keep rejecting.
  throw new UnprocessableEntityException(text);
}
