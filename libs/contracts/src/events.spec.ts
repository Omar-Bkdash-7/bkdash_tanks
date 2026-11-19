import { describe, expect, it } from 'vitest';
import {
  procurementPurchaseInvoiceConfirmedDataSchema,
  procurementSupplierPaymentRecordedDataSchema,
  productionFuelUsageRecordedDataSchema,
  productionRunCompletedDataSchema,
} from './events.js';

const schemas = [
  procurementPurchaseInvoiceConfirmedDataSchema,
  procurementSupplierPaymentRecordedDataSchema,
  productionRunCompletedDataSchema,
  productionFuelUsageRecordedDataSchema,
];

/**
 * Every event payload that carries a `businessDate` refuses a day that does
 * not exist: the consumer would otherwise apply a movement (or a payment) on
 * 3 March for a document dated 31 February.
 */
describe('event payload business dates', () => {
  it.each(schemas.map((schema, index) => [index, schema] as const))(
    'schema #%i refuses an impossible day and accepts a real one',
    (_index, schema) => {
      const businessDate = schema.shape.businessDate;
      expect(businessDate.safeParse('2026-02-31').success).toBe(false);
      expect(businessDate.safeParse('2026-02-28').success).toBe(true);
      expect(businessDate.safeParse('31/02/2026').success).toBe(false);
    },
  );
});
