import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  INVENTORY_AVAILABILITY_CHECK_RPC,
  SALES_CATALOG_ITEMS_RPC,
  SALES_CUSTOMERS_ME_RPC,
  SALES_CUSTOMERS_STATEMENT_RPC,
  SALES_ORDERS_CREATE_RPC,
  SALES_ORDERS_GET_RPC,
  SALES_ORDERS_LIST_RPC,
  availabilityCheckMessageSchema,
  availabilityCheckResponseSchema,
  catalogItemSchema,
  catalogItemsMessageSchema,
  catalogItemsResponseSchema,
  customerMeMessageSchema,
  customerMeResponseSchema,
  orderCreateMessageSchema,
  orderCreateResponseSchema,
  orderGetMessageSchema,
  orderGetResponseSchema,
  orderStatusSchema,
  ordersListMessageSchema,
  ordersListResponseSchema,
  salesStatementFormatSchema,
  salesStatementMessageSchema,
  salesStatementResponseSchema,
  salesCurrencySchema,
  type AccessTokenClaims,
  type AvailabilityCheckResponse,
  type CatalogItem,
  type CatalogItemsResponse,
  type CatalogItemsMessage,
  type CustomerMeMessage,
  type CustomerMeResponse,
  type CustomerSnapshot,
  type OrderCreateMessage,
  type OrderCreateResponse,
  type OrderGetMessage,
  type OrderGetResponse,
  type OrderSnapshot,
  type OrdersListMessage,
  type OrdersListResponse,
  type SalesStatementMessage,
  type SalesStatementResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { assertClaim } from '../auth/claim-checks.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';
import { statementQuerySchema } from './customers.controller.js';

/**
 * The customer app (M4.11): `/v1/me/*`.
 *
 * Every route starts by asking sales who the token belongs to
 * (`sales.customers.me` with the token's `sub`). That is the whole isolation
 * design: the routes take no customer id, no document id belonging to anybody
 * else, and no query that could name another account — the scope is resolved
 * once, from the session, and everything below it uses that one id. A foreign
 * order asked for by id is `not_found`, never `forbidden` (the service's hard
 * scope, and the difference leaks nothing about who owns it).
 *
 * `/catalog` is the one place the gateway joins two services (ADR-057): prices
 * come from sales (the customer's price list) and availability from inventory
 * (the balance). Neither may copy the other's numbers, so the join happens at
 * the edge, in the answer only.
 *
 * No permission is required beyond being signed in: a customer account holds
 * `sales:*` for nothing, and the scope — not a claim — is what keeps its
 * documents its own.
 */

const orderIdSchema = z.uuid();

export const meCatalogQuerySchema = z
  .object({
    currency: salesCurrencySchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const meOrdersQuerySchema = z
  .object({
    status: orderStatusSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

/**
 * The catalog the gateway composes: sales' priced rows joined with
 * inventory's availability (ADR-057). The contract schema deliberately has no
 * availability, so the HTTP body needs its own documented shape or the
 * generated client cannot read the stock it was served for.
 */
const availabilitySchema = z
  .object({ onHand: z.string(), reserved: z.string(), available: z.string() })
  .strict();

const catalogResponseSchema = z
  .object({
    customerId: z.uuid(),
    priceListId: z.uuid().nullable(),
    priceListCode: z.string().nullable(),
    items: z.array(
      catalogItemSchema.extend({ availability: availabilitySchema.nullable() }).strict(),
    ),
    total: z.int().min(0),
    limit: z.int().min(1).max(200),
    offset: z.int().min(0),
  })
  .strict();

const createOrderBodySchema = orderCreateMessageSchema.omit({
  actor: true,
  source: true,
  customerId: true,
});

const ORDER_EXAMPLE = {
  currency: 'SYP',
  deliveryMethod: 'PICKUP',
  lines: [{ itemId: '018f0000-0000-7cc2-9d3e-0000000000a1', quantity: '3' }],
};

@ApiTags('me')
@ApiBearerAuth('authAccessToken')
@Controller('me')
export class MeController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  /** The customer behind the token; `not_found` when none is linked (M4.3). */
  private async account(claims: AccessTokenClaims | undefined): Promise<CustomerSnapshot> {
    if (claims === undefined) {
      throw new UnauthorizedException({
        code: 'customer_required',
        message: 'A signed-in customer is required',
      });
    }
    const payload: CustomerMeMessage = { userId: claims.sub };
    const response = await this.rpc.call<CustomerMeResponse>({
      queue: SALES_CUSTOMERS_ME_RPC,
      request: customerMeMessageSchema,
      payload,
      response: customerMeResponseSchema,
    });
    if (!response.ok) {
      throwRefusal('not_found', 'no customer account is linked to this user');
    }
    return response.customer;
  }

  /**
   * Availability for the catalog's items, asked of inventory at ONE unit: the
   * catalog answers "is there any", not "is there enough" — the quantity is
   * only known once the customer picks one, and inventory decides then.
   *
   * Two different things must not look alike:
   *
   * - **inventory does not know an item** (`unknown_item`, with the ids): one
   *   stale price row — an item archived after the price was recorded — is a
   *   `null` line, and the rest of the catalog is still answered. The call is
   *   retried once without those ids, because inventory's refusal carries no
   *   balances for the OTHER items either;
   * - **inventory did not answer at all**: the RPC throws and the route becomes
   *   a 502 (`DomainRpcClient`'s rule). A catalog that quietly showed every
   *   item as unavailable during an outage would be the worst answer: it is
   *   indistinguishable from an empty shelf.
   */
  private async availabilityOf(items: CatalogItem[]): Promise<{
    known: Map<string, { onHand: string; reserved: string; available: string }>;
    unknown: Set<string>;
  }> {
    const known = new Map<string, { onHand: string; reserved: string; available: string }>();
    const unknown = new Set<string>();
    let pending = items.map((item) => item.itemId);

    // At most three rounds: each one drops the ids inventory just refused, so
    // the loop ends when nothing is pending or when inventory keeps naming
    // something already refused (which the filter makes impossible).
    for (let round = 0; round < 3 && pending.length > 0; round += 1) {
      const response = await this.rpc.call<AvailabilityCheckResponse>({
        queue: INVENTORY_AVAILABILITY_CHECK_RPC,
        request: availabilityCheckMessageSchema,
        payload: {
          lines: pending.map((itemId) => ({ itemId, quantity: '1' })),
        },
        response: availabilityCheckResponseSchema,
      });
      if (response.ok) {
        for (const line of response.lines) {
          known.set(line.itemId, {
            onHand: line.onHand,
            reserved: line.reserved,
            available: line.available,
          });
        }
        break;
      }
      for (const itemId of response.itemIds) {
        unknown.add(itemId);
      }
      pending = pending.filter((itemId) => !unknown.has(itemId));
    }
    // Anything still pending after the last round is an id inventory would not
    // price either; the app shows it without a balance rather than with a zero.
    for (const itemId of pending) {
      unknown.add(itemId);
    }

    return { known, unknown };
  }

  @Get('catalog')
  @ApiOperation({
    summary: "The customer's own catalog: their prices, and what is in stock",
    description:
      'Items of the customer’s price list (or the default one), one row per ' +
      'item with its quantity tiers, joined with inventory’s availability at ' +
      'one unit. Nothing here can name another customer’s list.',
  })
  @ApiQuery({
    name: 'currency',
    required: false,
    example: 'SYP',
    description: 'Only rows of this currency.',
  })
  @ApiQuery({
    name: 'search',
    required: false,
    description: 'Matches the SKU or the name.',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    schema: { type: 'integer', minimum: 0, default: 0 },
  })
  @ApiResponse({
    status: 200,
    description:
      'The catalog: { customerId, priceListId, priceListCode, items, total, ' +
      'limit, offset }, each item carrying `availability` (onHand, reserved, ' +
      'available) or `null` when inventory does not know that item.',
    schema: zodBodySchema(catalogResponseSchema),
  })
  @ApiResponse({
    status: 502,
    description:
      'Inventory did not answer at all — every `availability` stays unknown ' +
      'instead of being reported as unavailable',
  })
  @ApiResponse({ status: 404, description: 'No customer account for this user' })
  @ApiResponse({ status: 422, description: 'no_price_list' })
  @ApiResponse({ status: 502, description: 'A service did not answer' })
  async catalog(
    @Query(new ZodValidationPipe(meCatalogQuerySchema))
    query: z.infer<typeof meCatalogQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{
    customerId: string;
    priceListId: string | null;
    priceListCode: string | null;
    items: Array<
      CatalogItem & {
        availability: {
          onHand: string;
          reserved: string;
          available: string;
        } | null;
      }
    >;
    total: number;
    limit: number;
    offset: number;
  }> {
    const customer = await this.account(claims);
    const payload: CatalogItemsMessage = {
      ...query,
      customerId: customer.customerId,
    };
    const catalog = await this.rpc.call<CatalogItemsResponse>({
      queue: SALES_CATALOG_ITEMS_RPC,
      request: catalogItemsMessageSchema,
      payload,
      response: catalogItemsResponseSchema,
    });
    if (!catalog.ok) {
      throwRefusal(catalog.reason);
    }
    const availability = await this.availabilityOf(catalog.items);
    return {
      customerId: catalog.customerId,
      priceListId: catalog.priceListId,
      priceListCode: catalog.priceListCode,
      items: catalog.items.map((item) => ({
        ...item,
        // null means "inventory does not know this item"; an outage is a 502,
        // so a null is never read as "we could not ask".
        availability: availability.known.get(item.itemId) ?? null,
      })),
      total: catalog.total,
      limit: catalog.limit,
      offset: catalog.offset,
    };
  }

  @Get('orders')
  @ApiOperation({
    summary: "This customer's orders",
    description: 'Always scoped to the session’s customer, never to a query.',
  })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    schema: { type: 'integer', minimum: 0, default: 0 },
  })
  @ApiResponse({ status: 200, description: 'The page of this customer’s orders' })
  @ApiResponse({ status: 404, description: 'No customer account for this user' })
  async orders(
    @Query(new ZodValidationPipe(meOrdersQuerySchema))
    query: z.infer<typeof meOrdersQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<Omit<OrdersListResponse, 'ok'>> {
    const customer = await this.account(claims);
    const payload: OrdersListMessage = {
      ...query,
      customerId: customer.customerId,
    };
    return this.rpc.call<OrdersListResponse>({
      queue: SALES_ORDERS_LIST_RPC,
      request: ordersListMessageSchema,
      payload,
      response: ordersListResponseSchema,
    });
  }

  @Post('orders')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Place an order: it starts REQUESTED and staff are alerted',
    description:
      'The source is the gateway’s (CUSTOMER_APP) and the customer is the ' +
      'session’s. A manual unitPrice is refused: the catalog prices the line.',
  })
  @ApiBody({
    schema: zodBodySchema(createOrderBodySchema),
    examples: { pickup: { summary: 'Three cartons', value: ORDER_EXAMPLE } },
  })
  @ApiResponse({ status: 201, description: 'The REQUESTED order' })
  @ApiResponse({ status: 403, description: 'A manual price without its claim' })
  @ApiResponse({ status: 422, description: 'Unknown item, no price or bad money' })
  async createOrder(
    @Body(new ZodValidationPipe(createOrderBodySchema))
    body: z.infer<typeof createOrderBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ order: OrderSnapshot }> {
    const customer = await this.account(claims);
    if (body.lines.some((line) => line.unitPrice !== undefined)) {
      assertClaim(claims, 'sales:override-price', 'a manual line price');
    }
    const payload: OrderCreateMessage = {
      ...body,
      source: 'CUSTOMER_APP',
      customerId: customer.customerId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<OrderCreateResponse>({
      queue: SALES_ORDERS_CREATE_RPC,
      request: orderCreateMessageSchema,
      payload,
      response: orderCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }

  @Get('orders/:orderId')
  @ApiParam({ name: 'orderId', format: 'uuid' })
  @ApiOperation({
    summary: "One of this customer's orders",
    description: 'Another customer’s order id is 404: the scope is `not_found`.',
  })
  @ApiResponse({ status: 200, description: 'The order with its lines' })
  @ApiResponse({ status: 404, description: 'not_found (or not this customer’s)' })
  async order(
    @Param('orderId', new ZodValidationPipe(orderIdSchema)) orderId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ order: OrderSnapshot }> {
    const customer = await this.account(claims);
    const payload: OrderGetMessage = {
      orderId,
      customerId: customer.customerId,
    };
    const response = await this.rpc.call<OrderGetResponse>({
      queue: SALES_ORDERS_GET_RPC,
      request: orderGetMessageSchema,
      payload,
      response: orderGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { order: response.order };
  }

  @Get('statement')
  @ApiOperation({
    summary: "This customer's statement in one currency",
    description:
      'openingBalance + the window entries = closingBalance; format=CSV also ' +
      'returns the rendered document.',
  })
  @ApiQuery({ name: 'currency', required: true, example: 'SYP' })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({
    name: 'format',
    required: false,
    enum: salesStatementFormatSchema.options,
    description: 'JSON (default) or CSV.',
  })
  @ApiResponse({ status: 200, description: 'The statement' })
  @ApiResponse({ status: 404, description: 'No customer account for this user' })
  @ApiResponse({ status: 422, description: 'invalid_currency' })
  async statement(
    @Query(new ZodValidationPipe(statementQuerySchema))
    query: z.infer<typeof statementQuerySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<SalesStatementResponse & { ok: true }> {
    const customer = await this.account(claims);
    const payload: SalesStatementMessage = {
      ...query,
      customerId: customer.customerId,
    };
    const response = await this.rpc.call<SalesStatementResponse>({
      queue: SALES_CUSTOMERS_STATEMENT_RPC,
      request: salesStatementMessageSchema,
      payload,
      response: salesStatementResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return response;
  }
}
