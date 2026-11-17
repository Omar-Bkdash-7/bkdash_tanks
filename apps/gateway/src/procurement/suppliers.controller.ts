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
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { z } from 'zod';
import {
  PROCUREMENT_SUPPLIERS_CREATE_RPC,
  PROCUREMENT_SUPPLIERS_DEACTIVATE_RPC,
  PROCUREMENT_SUPPLIERS_GET_RPC,
  PROCUREMENT_SUPPLIERS_LIST_RPC,
  PROCUREMENT_SUPPLIERS_UPDATE_RPC,
  supplierCreateMessageSchema,
  supplierCreateResponseSchema,
  supplierDeactivateMessageSchema,
  supplierDeactivateResponseSchema,
  supplierGetMessageSchema,
  supplierGetResponseSchema,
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
    defaultCurrency: z.string().trim().regex(/^[A-Z]{3}$/).optional(),
    paymentTermsDays: z.number().int().min(0).max(365).optional(),
    notes: z.string().trim().max(4_000).optional(),
  })
  .strict();

const updateBodySchema = createBodySchema.partial().extend({
  isActive: z.boolean().optional(),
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
    return this.rpc.call<SuppliersListResponse>({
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
    schema: { type: 'object' },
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
