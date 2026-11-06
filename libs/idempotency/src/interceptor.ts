import {
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import type { Observable } from 'rxjs';
import type { IdempotencyStoreClient } from './client.js';
import { IDEMPOTENCY_KEY_MAX } from './limits.js';
import { idempotencyScope, requestHash } from './hash.js';
import {
  claim,
  complete,
  discard,
  readLive,
  type IdempotencyRecord,
} from './store.js';

/**
 * The HTTP idempotency interceptor of docs/design/16-libs.md:
 *
 * > The interceptor reads `Idempotency-Key`; scope = userId + route path;
 * > the request hash is SHA-256 of canonical JSON (method, path, body with
 * > stable key order). It inserts the IN_PROGRESS row first and maps a
 * > unique violation to the existing record. Expired keys (`expiresAt`)
 * > count as absent. Same key and different hash returns 422; IN_PROGRESS
 * > returns 409; COMPLETED with a matching hash replays the stored status
 * > code and body. A non-2xx result deletes the key so the client can retry.
 *
 * Wiring (no Nest module needed — same shape as `OutboxService`):
 *
 * ```ts
 * const idempotent = new IdempotencyInterceptor({
 *   client: prisma, // satisfies IdempotencyStoreClient structurally
 * });
 *
 * @UseInterceptors(idempotent)
 * @Post()
 * create() { … }
 * ```
 *
 * Routes never touched by the header pass through untouched (the
 * `Idempotency-Key` header opts a request in). Nest sets the ROUTE's own
 * status code (default 201 for POST, or `@HttpCode`) BEFORE the interceptor
 * chain runs, so after the handler resolves, `response.statusCode` IS the
 * real status code the response will carry — recorded verbatim, and
 * re-applied verbatim on replay (`response.status(code)` from the
 * interceptor wins over the pre-set default, which is exactly how a 201
 * replay stays 201).
 */

/** The structural pieces of the HTTP layer the interceptor needs. */
export interface IdempotencyHttpRequest {
  method?: unknown;
  headers: Record<string, unknown>;
  /** Express `req.path` (URL minus the query string), when present. */
  path?: unknown;
  url?: unknown;
  body?: unknown;
  /** The identity the auth guard attaches (`id` / `sub` / `userId` / string). */
  user?: unknown;
}

export interface IdempotencyHttpResponse {
  statusCode?: unknown;
  status(code: number): unknown;
}

/** Key-holder TTL: "Keys expire after 24 hours" (16-libs.md). */
export const DEFAULT_TTL_HOURS = 24;

export interface IdempotencyOptions {
  /** Raw-SQL client over `idempotency_keys` (structural — PrismaService fits). */
  client: IdempotencyStoreClient;
  /** TTL of a claimed key in hours; default 24 (16-libs.md). */
  ttlHours?: number;
  /**
   * Where the user id comes from (defaults to the identity the auth guard
   * attaches to `request.user`: `id` → `sub` → `userId`, else `anonymous`).
   */
  subjectOf?: (request: IdempotencyHttpRequest) => string;
}

const CONFLICT_MESSAGE = 'Idempotency-Key request is still in progress';
const MISMATCH_MESSAGE = 'Idempotency-Key was already used for a different request';

export class IdempotencyInterceptor implements NestInterceptor {
  private readonly ttlHours: number;

  constructor(private readonly options: IdempotencyOptions) {
    if (
      this.options === undefined ||
      this.options === null ||
      typeof this.options.client !== 'object' ||
      this.options.client === null
    ) {
      throw new Error(
        'idempotency: a client (IdempotencyStoreClient) is required',
      );
    }
    const ttl = this.options.ttlHours ?? DEFAULT_TTL_HOURS;
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new Error(
        `idempotency: ttlHours must be a positive integer (${String(ttl)})`,
      );
    }
    this.ttlHours = ttl;
  }

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    const http = context.switchToHttp();
    const request = http.getRequest<IdempotencyHttpRequest>();
    const response = http.getResponse<IdempotencyHttpResponse>();

    const key = keyOf(request);
    if (key === null) {
      return next.handle(); // no (usable) Idempotency-Key: pass through
    }
    if (key.length > IDEMPOTENCY_KEY_MAX) {
      throw new BadRequestException(
        `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX} characters`,
      );
    }

    const client = this.options.client;
    const method = String(request.method ?? '').toUpperCase();
    const route = routePathOf(request);
    const scope = idempotencyScope(this.subjectOf(request), route);
    const hash = requestHash(method, route, request.body);
    const expiresAt = new Date(Date.now() + this.ttlHours * 3_600_000);
    const ids = { scope, key, requestHash: hash, expiresAt };

    for (let attempt = 0; attempt < 3; attempt++) {
      if (await claim(client, ids)) {
        return this.executeClaimed(response, next, ids);
      }
      // Conflict: map the live record through the 409 / replay / 422 rules.
      // A null record means the row expired inside the microsecond window
      // between our conflict check and the read ("expired counts as
      // absent") — re-claim it.
      const record = await readLive(client, scope, key);
      if (record !== null) {
        return this.mapExisting(response, record, hash);
      }
    }
    throw new ConflictException(CONFLICT_MESSAGE);
  }

  /** The owned IN_PROGRESS row: run the handler, then record or discard. */
  private async executeClaimed(
    response: IdempotencyHttpResponse,
    next: CallHandler,
    ids: { scope: string; key: string; requestHash: string },
  ): Promise<Observable<unknown>> {
    try {
      const value = await lastValueFrom(next.handle(), { defaultValue: undefined });
      // Nest pre-applied the route's own status (or @HttpCode) before the
      // interceptor chain — after the handler resolved, this IS the code
      // the response carries.
      const code =
        typeof response.statusCode === 'number' &&
        Number.isInteger(response.statusCode)
          ? response.statusCode
          : 200;
      if (code >= 200 && code < 300) {
        await complete(this.options.client, {
          scope: ids.scope,
          key: ids.key,
          requestHash: ids.requestHash,
          responseCode: code,
          responseBody: value ?? null,
        });
      } else {
        // A non-2xx result deletes the key so the client can retry
        // (16-libs.md) — the response still flows out as-is.
        await discard(this.options.client, ids.scope, ids.key);
      }
      return of(value);
    } catch (error) {
      // The handler threw — without a completed record the claim must go so
      // a retry with the same key executes again.
      try {
        await discard(this.options.client, ids.scope, ids.key);
      } catch {
        // The domain error wins; a stranded claim expires within the TTL.
      }
      throw error;
    }
  }

  /** 422 on request mismatch, 409 on a live IN_PROGRESS row, else replay. */
  private mapExisting(
    response: IdempotencyHttpResponse,
    record: IdempotencyRecord,
    requestHash: string,
  ): Observable<unknown> {
    if (record.requestHash !== requestHash) {
      throw new UnprocessableEntityException(MISMATCH_MESSAGE);
    }
    if (record.status === 'IN_PROGRESS') {
      throw new ConflictException(CONFLICT_MESSAGE);
    }
    response.status(record.responseCode ?? 200);
    return of(record.responseBody);
  }

  private subjectOf(request: IdempotencyHttpRequest): string {
    const raw = this.options.subjectOf
      ? this.options.subjectOf(request)
      : defaultSubject(request);
    const subject = raw === undefined || raw === null ? '' : String(raw);
    return subject === '' ? 'anonymous' : subject;
  }
}

/** The `Idempotency-Key` header value, or null when absent/empty. */
function keyOf(request: IdempotencyHttpRequest): string | null {
  const raw = request.headers?.['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    return null;
  }
  const key = value.trim();
  return key === '' ? null : key;
}

/** The route path (URL minus query string) of the request. */
function routePathOf(request: IdempotencyHttpRequest): string {
  if (typeof request.path === 'string' && request.path !== '') {
    return request.path;
  }
  const url = typeof request.url === 'string' ? request.url : '';
  const pathname = url.split('?')[0] ?? '';
  return pathname === '' ? '/' : pathname;
}

/**
 * Default identity extraction: auth guards attach the user to
 * `request.user` as `id` / `sub` / `userId` (or a bare string); anything
 * else is `anonymous`.
 */
function defaultSubject(request: IdempotencyHttpRequest): string {
  const user = request.user;
  if (typeof user === 'string' && user !== '') {
    return user;
  }
  if (user !== null && typeof user === 'object') {
    const record = user as Record<string, unknown>;
    const candidate = record.id ?? record.sub ?? record.userId;
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      return String(candidate);
    }
  }
  return 'anonymous';
}
