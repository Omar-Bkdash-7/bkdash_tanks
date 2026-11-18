import {
  SALES_CUSTOMER_APPROVED_EVENT,
  salesCustomerApprovedDataSchema,
  type EventEnvelope,
} from '@bkdash/contracts';
import { EventConsumer } from '@bkdash/messaging';
import type { Channel } from 'amqplib';
import type { NotificationService } from '../notification.service.js';

/** The queue pair of the sales → notification events (M4.3). */
export const NOTIFICATION_SALES_QUEUE = 'notification.sales';
export const NOTIFICATION_SALES_DLQ = 'notification.sales.dlq';

/**
 * Sends the approval email of 08-sales.md rule 6: staff approved a
 * self-registered customer, so the customer learns the account is usable.
 *
 * The row is recorded before SMTP and deduplicated on the source event id
 * (`notifications` ledger), so a redelivery after a crash is one email; a
 * failed send throws and rides the EventConsumer delay-queue backoff
 * (12-events.md retry policy) with the row marked FAILED for review.
 */
export class SalesEventsConsumer extends EventConsumer {
  private readonly notifications: NotificationService;

  constructor(channel: Channel, notifications: NotificationService) {
    super(channel, NOTIFICATION_SALES_QUEUE, NOTIFICATION_SALES_DLQ);
    this.notifications = notifications;
  }

  protected async handleEnvelope(envelope: EventEnvelope): Promise<void> {
    if (envelope.type !== SALES_CUSTOMER_APPROVED_EVENT) {
      return;
    }
    const data = salesCustomerApprovedDataSchema.parse(envelope.data);
    await this.notifications.deliver({
      template: 'CUSTOMER_APPROVED',
      locale: data.locale,
      toAddress: data.email,
      // Persisted for review, never rendered (the template shows no data).
      params: { customerId: data.customerId },
      sourceEventId: envelope.id,
      correlationId: envelope.correlationId,
    });
  }

  static readonly patterns = [SALES_CUSTOMER_APPROVED_EVENT] as const;
}
