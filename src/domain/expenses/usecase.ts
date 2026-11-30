/**
 * Expense usecases.
 *
 * Thin by design: the branch comes from the session, and every write is a
 * simple insert or status flip. The rules that matter (branch resolution,
 * positive amount, no client-supplied branchId) are enforced by the
 * validation layer and the repository's scope filter.
 */
import { NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { ExpenseListResult, ExpenseView } from './entity';
import { CreateExpenseInput, ExpenseRepository } from './repository';
import { CreateExpensePayload, ExpenseStatusPayload } from './validation';

export class ListExpensesUsecase {
  constructor(private readonly repository: ExpenseRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<ExpenseListResult> {
    return this.repository.list(params, scope);
  }
}

export class GetExpenseUsecase {
  constructor(private readonly repository: ExpenseRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<ExpenseView> {
    const row = await this.repository.findByIdScoped(id, scope);
    if (!row) throw new NotFoundError('Expense');
    return row;
  }
}

export class CreateExpenseUsecase {
  constructor(private readonly repository: ExpenseRepository) {}

  execute(payload: CreateExpensePayload, scope: WriteScope, actorId: number | null): Promise<ExpenseView> {
    const branchId = requireWriteBranchId(scope, 'recording an expense');

    const input: CreateExpenseInput = {
      branchId,
      category: payload.category,
      amount: payload.amount,
      note: payload.note ?? null,
      recordedBy: actorId,
    };

    return this.repository.create(input);
  }
}

export class SetExpenseStatusUsecase {
  constructor(private readonly repository: ExpenseRepository) {}

  async execute(id: number, payload: ExpenseStatusPayload, scope: WriteScope): Promise<ExpenseView> {
    const branchId = requireWriteBranchId(scope, 'changing an expense status');

    const row = await this.repository.setStatus(id, branchId, payload.status);
    if (!row) throw new NotFoundError('Expense');
    return row;
  }
}
