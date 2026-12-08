/**
 * Expense usecases.
 *
 * Thin by design: the branch comes from the session, and every write is a
 * simple insert or status flip. The rules that matter (branch resolution,
 * positive amount, no client-supplied branchId) are enforced by the
 * validation layer and the repository's scope filter.
 *
 * A RESTOCK expense is the one place where a usecase has real work: before
 * anything is written it must prove that every line names a service this branch
 * is allowed to buy (active, stock-tracked, global or its own), and it derives
 * the amount from the lines rather than trusting a client total.
 */
import { NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { ExpenseKind, ExpenseListResult, ExpenseView } from './entity';
import { CreateExpenseInput, ExpenseRepository } from './repository';
import { assertNoDuplicateServices, computeRestockAmount } from './restock';
import { assertRestockableServices } from '../shared/restockable';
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

  async execute(
    payload: CreateExpensePayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ExpenseView> {
    const branchId = requireWriteBranchId(scope, 'recording an expense');
    const kind: ExpenseKind = payload.kind ?? 'OPERATIONAL';

    if (kind === 'RESTOCK') {
      const items = payload.items ?? [];
      assertNoDuplicateServices(items);
      await this.assertBuyableServices(branchId, items.map((item) => item.serviceId));

      const input: CreateExpenseInput = {
        branchId,
        kind,
        category: payload.category,
        // Derived, never accepted: the client's `amount` was rejected by the
        // validation layer, and the total is recomputed from the lines here.
        amount: computeRestockAmount(items),
        note: payload.note ?? null,
        recordedBy: actorId,
        items,
      };

      return this.repository.create(input);
    }

    // OPERATIONAL — unchanged behaviour. `amount` is guaranteed present by the
    // schema; the guard is here so the type is narrowed without a cast.
    if (payload.amount === undefined) {
      throw new ValidationError('amount is required for an operational expense');
    }

    const input: CreateExpenseInput = {
      branchId,
      kind: 'OPERATIONAL',
      category: payload.category,
      amount: payload.amount,
      note: payload.note ?? null,
      recordedBy: actorId,
    };

    return this.repository.create(input);
  }

  /**
   * Every line must name a service this branch may buy.
   *
   * The four rules live in `assertRestockableServices` because the shelf-in
   * endpoint (`POST /api/branch-stocks/restock`) must accept exactly the same
   * catalogue: only the money differs between the two paths, not the shelf.
   */
  private async assertBuyableServices(branchId: number, serviceIds: readonly number[]): Promise<void> {
    const services = await this.repository.findRestockServices(branchId, serviceIds);
    assertRestockableServices(services, serviceIds, branchId);
  }
}

export class SetExpenseStatusUsecase {
  constructor(private readonly repository: ExpenseRepository) {}

  async execute(
    id: number,
    payload: ExpenseStatusPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<ExpenseView> {
    const branchId = requireWriteBranchId(scope, 'changing an expense status');

    // The RESTOCK-specific grant (`branchExpenses canUpdate`) is checked by the
    // router, which is the only layer that holds the request: the row's kind is
    // read there before this usecase runs.
    const row = await this.repository.setStatus(id, branchId, payload.status, actorId);
    if (!row) throw new NotFoundError('Expense');
    return row;
  }
}
