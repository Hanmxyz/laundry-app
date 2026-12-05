/**
 * Usecases for the coin ledger (Android: MutasiKoin).
 *
 * The SIGN CONVENTION lives here, at the domain boundary:
 *
 *   BELI_SUPPLIER          positive  (coins enter the drawer stock)
 *   PANEN_COIN_BOX         negative  (harvested out of the machines)
 *   KOMPENSASI_MESIN_RUSAK negative  (handed to a customer for a broken machine)
 *   KOREKSI_AUDIT          free      (an audit fixes what the ledger missed)
 *
 * A client sends the natural count (positive); the usecase applies the sign so
 * the ledger column stays consistently signed no matter who typed the form.
 */
import { PaginationParams } from '../../utils/pagination';
import { optionalReadBranchId, requireWriteBranchId, WriteScope } from '../shared/tenant';
import {
  CoinBalanceView,
  CoinMovementListResult,
  CoinMovementRecord,
} from './entity';
import { CoinMovementFilters, CoinMovementRepository } from './repository';
import { CreateCoinMovementPayload } from './validation';

/**
 * Resolve the branch a ledger READ applies to — null for the consolidated
 * view (an ALL-scoped caller that selected no branch). The list then has no
 * branch filter (every row already carries its own branchId) and the balance
 * is the signed sum across every branch. Writes never consolidate
 * (`requireWriteBranchId`).
 */
function optionalReadBranch(scope: Record<string, unknown>): number | null {
  const scopeType = scope.scopeType === 'ALL' ? 'ALL' : 'BRANCH';
  return optionalReadBranchId({ scopeType, branchId: (scope.branchId as number | null) ?? null });
}

export class ListCoinMovementsUsecase {
  constructor(private readonly repository: CoinMovementRepository) {}

  async execute(
    params: PaginationParams,
    scope: Record<string, unknown>,
    filters: CoinMovementFilters
  ): Promise<CoinMovementListResult> {
    // Consolidated read: when the scope carries no branchId the repository's
    // where clause simply has no branch filter — every branch's movements are
    // listed, each row tagged with its own branchId. A BRANCH-scoped caller
    // always arrives pinned (resolveScope), so this never widens a branch's
    // view.
    return this.repository.list(params, scope, filters);
  }
}

export class RecordCoinMovementUsecase {
  constructor(private readonly repository: CoinMovementRepository) {}

  async execute(
    payload: CreateCoinMovementPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<CoinMovementRecord> {
    const branchId = requireWriteBranchId(scope, 'recording a coin movement');

    // The client sends the natural count; the ledger stores the signed delta.
    let quantity = Math.abs(payload.quantity);
    if (payload.type === 'PANEN_COIN_BOX' || payload.type === 'KOMPENSASI_MESIN_RUSAK') {
      quantity = -quantity;
    } else if (payload.type === 'KOREKSI_AUDIT') {
      // An audit correction is free-signed: the auditor types the delta itself.
      quantity = payload.quantity;
    }

    return this.repository.create({
      branchId,
      type: payload.type,
      quantity,
      note: payload.note,
      actorId,
    });
  }
}

export class GetCoinBalanceUsecase {
  constructor(private readonly repository: CoinMovementRepository) {}

  async execute(scope: Record<string, unknown>): Promise<CoinBalanceView> {
    const branchId = optionalReadBranch(scope);
    return this.repository.balance(branchId);
  }
}
