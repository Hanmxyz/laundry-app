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
import { ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import {
  CoinBalanceView,
  CoinMovementListResult,
  CoinMovementRecord,
} from './entity';
import { CoinMovementFilters, CoinMovementRepository } from './repository';
import { CreateCoinMovementPayload } from './validation';

/** A ledger read without a branch is meaningless — same rule as branch stock. */
function requireReadBranchId(scope: Record<string, unknown>): number {
  const branchId = scope.branchId;

  if (typeof branchId === 'number' && Number.isInteger(branchId) && branchId > 0) {
    return branchId;
  }

  throw new ValidationError(
    'Select a branch before reading coin movements: send the X-Branch-Id header (or ?branchId=) with a valid branch id.'
  );
}

export class ListCoinMovementsUsecase {
  constructor(private readonly repository: CoinMovementRepository) {}

  async execute(
    params: PaginationParams,
    scope: Record<string, unknown>,
    filters: CoinMovementFilters
  ): Promise<CoinMovementListResult> {
    requireReadBranchId(scope);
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
    const branchId = requireReadBranchId(scope);
    return this.repository.balance(branchId);
  }
}
