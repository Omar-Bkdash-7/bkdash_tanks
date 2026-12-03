import {
  customerDeletionCheckMessageSchema,
  customerMeMessageSchema,
  parseCustomerApproveMessage,
  parseCustomerCreateMessage,
  parseCustomerGetMessage,
  parseCustomerMergeMessage,
  parseCustomersListMessage,
  parseCustomerUpdateMessage,
  type CustomerApproveResponse,
  type CustomerCreateResponse,
  type CustomerDeletionCheckResponse,
  type CustomerGetResponse,
  type CustomerMeResponse,
  type CustomerMergeResponse,
  type CustomersListResponse,
  type CustomerUpdateResponse,
} from '@bkdash/contracts';
import type { CustomerService } from '../customers/customer.service.js';

/**
 * Parses one queue payload and delegates to the customer service (the
 * suppliers/equipment handlers' convention). `async` on purpose: a `ZodError`
 * from `parse` becomes a rejection, which is the shape the RpcServer's
 * try/catch expects.
 *
 * `sales:read`/`sales:write` are gateway claims (M4.11); nothing is decided
 * here.
 */
export class CustomerRpcHandlers {
  constructor(private readonly customers: CustomerService) {}

  async handleCreate(raw: unknown): Promise<CustomerCreateResponse> {
    return this.customers.create(parseCustomerCreateMessage(raw));
  }

  async handleUpdate(raw: unknown): Promise<CustomerUpdateResponse> {
    return this.customers.update(parseCustomerUpdateMessage(raw));
  }

  async handleGet(raw: unknown): Promise<CustomerGetResponse> {
    return this.customers.get(parseCustomerGetMessage(raw));
  }

  async handleMe(raw: unknown): Promise<CustomerMeResponse> {
    return this.customers.me(customerMeMessageSchema.parse(raw));
  }

  async handleDeletionCheck(raw: unknown): Promise<CustomerDeletionCheckResponse> {
    return this.customers.deletionCheck(customerDeletionCheckMessageSchema.parse(raw));
  }

  async handleList(raw: unknown): Promise<CustomersListResponse> {
    return this.customers.list(parseCustomersListMessage(raw));
  }

  async handleApprove(raw: unknown): Promise<CustomerApproveResponse> {
    return this.customers.approve(parseCustomerApproveMessage(raw));
  }

  async handleMerge(raw: unknown): Promise<CustomerMergeResponse> {
    return this.customers.merge(parseCustomerMergeMessage(raw));
  }
}
