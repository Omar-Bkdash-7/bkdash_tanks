import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  PROCUREMENT_SUPPLIERS_CREATE_RPC,
  PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
  PROCUREMENT_SUPPLIERS_GET_RPC,
  PROCUREMENT_SUPPLIERS_LIST_RPC,
  PROCUREMENT_SUPPLIERS_OPENING_BALANCE_RPC,
  PROCUREMENT_SUPPLIERS_STATEMENT_RPC,
  PROCUREMENT_SUPPLIERS_UPDATE_RPC,
  supplierCreateMessageSchema,
  supplierCreateResponseSchema,
  supplierDeactivateMessageSchema,
  supplierDeactivateResponseSchema,
  supplierGetMessageSchema,
  supplierGetResponseSchema,
  supplierOpeningBalanceMessageSchema,
  supplierOpeningBalanceResponseSchema,
  supplierStatementMessageSchema,
  supplierStatementResponseSchema,
  supplierSnapshotSchema,
  supplierUpdateMessageSchema,
  supplierUpdateResponseSchema,
  suppliersListMessageSchema,
  suppliersListResponseSchema,
  type AccessTokenClaims,
  type SupplierCreateMessage,
  type SupplierCreateResponse,
  type SupplierDeactivateMessage,
  type SupplierDeactivateResponse,
  type SupplierGetMessage,
  type SupplierGetResponse,
  type SupplierOpeningBalanceMessage,
  type SupplierOpeningBalanceResponse,
  type SupplierStatementEntry,
  type SupplierStatementMessage,
  type SupplierStatementResponse,
  type SupplierSnapshot,
  type SupplierUpdateMessage,
  type SupplierUpdateResponse,
  type SuppliersListMessage,
  type SuppliersListResponse,
} from '@bkdash/contracts';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { RequirePermissions } from '../auth/permissions.decorator.js';
import { DOMAIN_RPC } from '../tokens.js';
import type { DomainRpcPort } from '../domain/domain-rpc.port.js';
import { actorOf } from '../identity/identity.request-context.js';
import { throwRefusal } from '../http/refusals.js';
import { ZodValidationPipe } from '../http/zod-validation.pipe.js';
import { zodBodySchema } from '../http/api-schema.js';

/**
 * The supplier master (M2.11, 06-procurement.md): `/v1/suppliers`.
 * Suppliers are deactivated, never deleted (a ledger points at them).
 */

const supplierId = z.uuid();

const listQuerySchema = z
  .object({
    search: z.string().trim().min(1).max(120).optional(),
    includeInactive: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

const createBodySchema = z
  .object({
    code: z.string().trim().min(1).max(20),
    name: z.string().trim().min(1).max(160),
    contactName: z.string().trim().min(1).max(120).optional(),
    phone: z.string().trim().min(6).max(20).optional(),
    email: z.email().max(254).optional(),
    address: z.string().trim().max(4_000).optional(),
    taxNumber: z.string().trim().min(1).max(40).optional(),
    defaultCurrency: z
      .string()
      .trim()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    notes: z.string().trim().max(4_000).optional(),
  })
  .strict();

const updateBodySchema = createBodySchema.partial().extend({
  isActive: z.boolean().optional(),
});

/**
 * The go-live opening balance (flow 5 of 13-flows.md): signed, positive is
 * what we owe the supplier. The supplier and the actor come from the path and
 * the token, never from the body.
 */
const openingBalanceBodySchema = supplierOpeningBalanceMessageSchema.omit({
  actor: true,
  supplierId: true,
});

/** The statement window: one currency, optionally bounded by business dates. */
const statementQuerySchema = supplierStatementMessageSchema.omit({
  supplierId: true,
});

@ApiTags('suppliers')
@ApiBearerAuth('authAccessToken')
@Controller('suppliers')
export class SuppliersController {
  constructor(@Inject(DOMAIN_RPC) private readonly rpc: DomainRpcPort) {}

  @Get()
  @RequirePermissions('procurement:read')
  @ApiOperation({ summary: 'List suppliers (search code, name, contact, phone)' })
  async list(
    @Query(new ZodValidationPipe(listQuerySchema))
    query: z.infer<typeof listQuerySchema>,
  ): Promise<Omit<SuppliersListResponse, 'ok'>> {
    const payload: SuppliersListMessage = {
      ...query,
      includeInactive: query.includeInactive ?? false,
    };
    return this.rpc.callWithoutOk<SuppliersListResponse>({
      queue: PROCUREMENT_SUPPLIERS_LIST_RPC,
      request: suppliersListMessageSchema,
      payload,
      response: suppliersListResponseSchema,
    });
  }

  @Get(':supplierId')
  @RequirePermissions('procurement:read')
  @ApiOperation({ summary: 'One supplier' })
  async get(
    @Param('supplierId', new ZodValidationPipe(supplierId)) supplierId: string,
  ): Promise<{ supplier: SupplierSnapshot }> {
    const payload: SupplierGetMessage = { supplierId };
    const response = await this.rpc.call<SupplierGetResponse>({
      queue: PROCUREMENT_SUPPLIERS_GET_RPC,
      request: supplierGetMessageSchema,
      payload,
      response: supplierGetResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { supplier: response.supplier };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('procurement:write')
  @ApiOperation({ summary: 'Create a supplier' })
  @ApiBody({
    schema: zodBodySchema(createBodySchema),
    examples: {
      supplier: {
        summary: 'A local supplier',
        value: {
          code: 'SUP-001',
          name: 'Al-Noor Trading',
          phone: '+9647701234567',
          defaultCurrency: 'USD',
          paymentTermsDays: 30,
        },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'The supplier' })
  @ApiResponse({ status: 409, description: 'The code is already used' })
  async create(
    @Body(new ZodValidationPipe(createBodySchema))
    body: z.infer<typeof createBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ supplier: SupplierSnapshot }> {
    const payload: SupplierCreateMessage = { ...body, actor: actorOf(claims) };
    const response = await this.rpc.call<SupplierCreateResponse>({
      queue: PROCUREMENT_SUPPLIERS_CREATE_RPC,
      request: supplierCreateMessageSchema,
      payload,
      response: supplierCreateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { supplier: response.supplier };
  }

  @ApiBody({ schema: zodBodySchema(updateBodySchema) })
  @Patch(':supplierId')
  @RequirePermissions('procurement:write')
  @ApiOperation({ summary: 'Update a supplier (absent = unchanged, null = cleared)' })
  async update(
    @Param('supplierId', new ZodValidationPipe(supplierId)) supplierId: string,
    @Body(new ZodValidationPipe(updateBodySchema))
    body: z.infer<typeof updateBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ supplier: SupplierSnapshot }> {
    const payload: SupplierUpdateMessage = {
      ...body,
      supplierId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SupplierUpdateResponse>({
      queue: PROCUREMENT_SUPPLIERS_UPDATE_RPC,
      request: supplierUpdateMessageSchema,
      payload,
      response: supplierUpdateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { supplier: response.supplier };
  }

  @Post(':supplierId/opening-balance')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('procurement:write')
  @ApiOperation({
    summary: 'Enter the go-live opening balance of one currency',
    description:
      'One OPENING_BALANCE entry per (supplier, currency) on the go-live ' +
      'business date — never a fake purchase (02-conventions.md). The amount is ' +
      'signed: positive is what we owe the supplier. 409 already_opened when it ' +
      'was entered before, 409 entries_exist when the ledger already moved and ' +
      'the caller did not say allowNonEmpty.',
  })
  @ApiResponse({ status: 201, description: 'The entry' })
  @ApiResponse({ status: 404, description: 'supplier_not_found' })
  @ApiResponse({ status: 409, description: 'already_opened / entries_exist' })
  @ApiResponse({ status: 422, description: 'invalid_currency / invalid_fx_rate' })
  async openingBalance(
    @Param('supplierId', new ZodValidationPipe(supplierId)) supplierId: string,
    @Body(new ZodValidationPipe(openingBalanceBodySchema))
    body: z.infer<typeof openingBalanceBodySchema>,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ entry: SupplierStatementEntry }> {
    const payload: SupplierOpeningBalanceMessage = {
      ...body,
      supplierId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SupplierOpeningBalanceResponse>({
      queue: PROCUREMENT_SUPPLIERS_OPENING_BALANCE_RPC,
      request: supplierOpeningBalanceMessageSchema,
      payload,
      response: supplierOpeningBalanceResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { entry: response.entry };
  }

  @Get(':supplierId/statement')
  @RequirePermissions('procurement:read')
  @ApiOperation({
    summary: 'The supplier statement of one currency',
    description:
      'openingBalance + the window entries = closingBalance, because the ' +
      'balance is the sum of the ledger. The go-live reconciliation reads this ' +
      'after an import (M7.5).',
  })
  @ApiResponse({ status: 200, description: 'The statement' })
  @ApiResponse({ status: 404, description: 'supplier_not_found' })
  @ApiResponse({ status: 422, description: 'invalid_currency' })
  async statement(
    @Param('supplierId', new ZodValidationPipe(supplierId)) supplierId: string,
    @Query(new ZodValidationPipe(statementQuerySchema))
    query: z.infer<typeof statementQuerySchema>,
  ): Promise<Omit<Extract<SupplierStatementResponse, { ok: true }>, 'ok'>> {
    const payload: SupplierStatementMessage = { ...query, supplierId };
    const response = await this.rpc.call<SupplierStatementResponse>({
      queue: PROCUREMENT_SUPPLIERS_STATEMENT_RPC,
      request: supplierStatementMessageSchema,
      payload,
      response: supplierStatementResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    const { ok: _ok, ...statement } = response;
    return statement;
  }

  @Post(':supplierId/deactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('procurement:write')
  @ApiOperation({ summary: 'Deactivate a supplier (idempotent)' })
  async deactivate(
    @Param('supplierId', new ZodValidationPipe(supplierId)) supplierId: string,
    @CurrentUser() claims: AccessTokenClaims | undefined,
  ): Promise<{ supplier: SupplierSnapshot }> {
    const payload: SupplierDeactivateMessage = {
      supplierId,
      actor: actorOf(claims),
    };
    const response = await this.rpc.call<SupplierDeactivateResponse>({
      queue: PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
      request: supplierDeactivateMessageSchema,
      payload,
      response: supplierDeactivateResponseSchema,
    });
    if (!response.ok) {
      throwRefusal(response.reason);
    }
    return { supplier: response.supplier };
  }
}

export { supplierSnapshotSchema };
