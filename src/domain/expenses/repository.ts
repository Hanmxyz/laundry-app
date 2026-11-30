/**
 * Persistence contract for expenses (Android: Pengeluaran).
 */
import { PaginationParams } from '../../utils/pagination';
import { ExpenseListResult, ExpenseStatus, ExpenseView } from './entity';

export interface CreateExpenseInput {
  branchId: number;
  category: string;
  /** Decimal string, already shape-checked by the validation layer. */
  amount: string;
  note: string | null;
  recordedBy: number | null;
}

export interface ExpenseRepository {
  /** Scoped, paginated list. `?from=`, `?to=`, `?category=`, `?status=` narrow it. */
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<ExpenseListResult>;

  /** Scoped detail; outside the caller's scope -> null (404). */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ExpenseView | null>;

  create(input: CreateExpenseInput): Promise<ExpenseView>;

  /** Soft delete / re-activate. Returns null outside the caller's scope. */
  setStatus(id: number, branchId: number, status: ExpenseStatus): Promise<ExpenseView | null>;
}
