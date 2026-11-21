import {
  parseExpenseCategoriesListMessage,
  parseExpenseCategoryCreateMessage,
  parseExpenseCategoryUpdateMessage,
  parseFinanceAccountCreateMessage,
  parseFinanceAccountGetMessage,
  parseFinanceAccountUpdateMessage,
  parseFinanceAccountsListMessage,
  parseFinanceExpenseCreateMessage,
  parseFinanceExpenseGetMessage,
  parseFinanceExpenseVoidMessage,
  parseFinanceExpensesListMessage,
  parseFinanceMetricsRebuildMessage,
  type ExpenseCategoriesListResponse,
  type ExpenseCategoryCreateResponse,
  type ExpenseCategoryUpdateResponse,
  type FinanceAccountCreateResponse,
  type FinanceAccountGetResponse,
  type FinanceAccountUpdateResponse,
  type FinanceAccountsListResponse,
  type FinanceExpenseCreateResponse,
  type FinanceExpenseGetResponse,
  type FinanceExpenseVoidResponse,
  type FinanceExpensesListResponse,
  type FinanceMetricsRebuildResponse,
} from '@bkdash/contracts';
import type { AccountsService } from '../accounts/accounts.service.js';
import type { CategoriesService } from '../categories/categories.service.js';
import type { ExpensesService } from '../expenses/expenses.service.js';
import type { MetricsService } from '../metrics/metrics.service.js';

/**
 * Parses one queue payload and delegates to its service (the hr convention).
 * `async` on purpose: a `ZodError` from `parse` becomes a rejection, which is
 * the shape the RpcServer's try/catch expects.
 */
export class FinanceRpcHandlers {
  constructor(
    private readonly accounts: AccountsService,
    private readonly categories: CategoriesService,
    private readonly expenses: ExpensesService,
    private readonly metrics: MetricsService,
  ) {}

  async handleMetricsRebuild(
    raw: unknown,
  ): Promise<FinanceMetricsRebuildResponse> {
    const message = parseFinanceMetricsRebuildMessage(raw);
    const result = await this.metrics.rebuild({
      ...(message.dateFrom === undefined ? {} : { from: message.dateFrom }),
      ...(message.dateTo === undefined ? {} : { to: message.dateTo }),
    });
    return { ok: true, ...result };
  }

  async handleAccountCreate(raw: unknown): Promise<FinanceAccountCreateResponse> {
    return this.accounts.create(parseFinanceAccountCreateMessage(raw));
  }

  async handleAccountUpdate(raw: unknown): Promise<FinanceAccountUpdateResponse> {
    return this.accounts.update(parseFinanceAccountUpdateMessage(raw));
  }

  async handleAccountGet(raw: unknown): Promise<FinanceAccountGetResponse> {
    return this.accounts.get(parseFinanceAccountGetMessage(raw));
  }

  async handleAccountList(raw: unknown): Promise<FinanceAccountsListResponse> {
    return this.accounts.list(parseFinanceAccountsListMessage(raw));
  }

  async handleCategoryCreate(
    raw: unknown,
  ): Promise<ExpenseCategoryCreateResponse> {
    return this.categories.create(parseExpenseCategoryCreateMessage(raw));
  }

  async handleCategoryUpdate(
    raw: unknown,
  ): Promise<ExpenseCategoryUpdateResponse> {
    return this.categories.update(parseExpenseCategoryUpdateMessage(raw));
  }

  async handleCategoryList(
    raw: unknown,
  ): Promise<ExpenseCategoriesListResponse> {
    return this.categories.list(parseExpenseCategoriesListMessage(raw));
  }

  async handleExpenseCreate(raw: unknown): Promise<FinanceExpenseCreateResponse> {
    return this.expenses.create(parseFinanceExpenseCreateMessage(raw));
  }

  async handleExpenseVoid(raw: unknown): Promise<FinanceExpenseVoidResponse> {
    return this.expenses.void(parseFinanceExpenseVoidMessage(raw));
  }

  async handleExpenseGet(raw: unknown): Promise<FinanceExpenseGetResponse> {
    return this.expenses.get(parseFinanceExpenseGetMessage(raw));
  }

  async handleExpenseList(raw: unknown): Promise<FinanceExpensesListResponse> {
    return this.expenses.list(parseFinanceExpensesListMessage(raw));
  }
}
