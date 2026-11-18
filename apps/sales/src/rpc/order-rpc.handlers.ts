import {
  parseOrderCancelMessage,
  parseOrderConfirmMessage,
  parseOrderCreateMessage,
  parseOrderGetMessage,
  parseOrderRejectMessage,
  parseOrdersListMessage,
  type OrderCancelResponse,
  type OrderConfirmResponse,
  type OrderCreateResponse,
  type OrderGetResponse,
  type OrderRejectResponse,
  type OrdersListResponse,
} from '@bkdash/contracts';
import type { OrderService } from '../orders/order.service.js';

/**
 * Parses one order queue payload and delegates to the service (the customer
 * handlers' convention). Permissions are gateway claims (M4.11): `sales:write`
 * for the transitions, `sales:override-price` for a manual line price.
 */
export class OrderRpcHandlers {
  constructor(private readonly orders: OrderService) {}

  async handleCreate(raw: unknown): Promise<OrderCreateResponse> {
    return this.orders.create(parseOrderCreateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<OrderGetResponse> {
    return this.orders.get(parseOrderGetMessage(raw));
  }

  async handleList(raw: unknown): Promise<OrdersListResponse> {
    return this.orders.list(parseOrdersListMessage(raw));
  }

  async handleConfirm(raw: unknown): Promise<OrderConfirmResponse> {
    return this.orders.confirm(parseOrderConfirmMessage(raw));
  }

  async handleCancel(raw: unknown): Promise<OrderCancelResponse> {
    return this.orders.cancel(parseOrderCancelMessage(raw));
  }

  async handleReject(raw: unknown): Promise<OrderRejectResponse> {
    return this.orders.reject(parseOrderRejectMessage(raw));
  }
}
