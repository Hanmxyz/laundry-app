/**
 * Persistence contract for the coin ledger. Interface only — the Prisma
 * implementation lives in `src/data/db/coinMovementRepository.ts`.
 */
import { PaginationParams } from '../../utils/pagination';
import {
  CoinBalanceView,
  CoinMovementListResult,
  CoinMovementRecord,
  ManualCoinMovementType,
} from './entity';

export interface CreateCoinMovementInput {
  branchId: number;
  type: ManualCoinMovementType;
  /** Signed delta; sign conventions are enforced in the usecase. */
  quantity: number;
  note?: string;
  actorId: number | null;
}

export interface CoinMovementFilters {
  /** `YYYY-MM-DD` bounds on created_at (inclusive days). */
  from?: string;
  to?: string;
  type?: string;
}

export interface CoinMovementRepository {
  /** Scoped, paginated history, newest first. */
  list(
    params: PaginationParams,
    scope: Record<string, unknown>,
    filters: CoinMovementFilters
  ): Promise<CoinMovementListResult>;

  /** Append a manual movement row. The ledger is append-only: no update/delete. */
  create(input: CreateCoinMovementInput): Promise<CoinMovementRecord>;

  /** `SUM(quantity)` for one branch — the current drawer balance. */
  balance(branchId: number): Promise<CoinBalanceView>;
}
