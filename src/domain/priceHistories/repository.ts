/**
 * Persistence contract for price histories (Android: PerubahanHarga).
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/priceHistoryRepository.ts`.
 *
 * There is NO create/update/delete method: the only writers are the price
 * paths themselves (the service PUT and the branch override upsert), inside
 * their own transactions. The API surface is read-only by construction.
 */
import { PaginationParams } from '../../utils/pagination';
import { PriceHistoryListResult } from './entity';

/**
 * What a price change looks like to the writer that just made it, before it is
 * written. `branchId = null` means a BASE (catalogue) change.
 */
export interface RecordPriceChangeInput {
  serviceId: number;
  branchId: number | null;
  oldPrice: string | null;
  newPrice: string;
  changedBy: number | null;
}

export interface PriceHistoryRepository {
  /**
   * Scoped, paginated list. A BRANCH caller sees its own branch's rows PLUS the
   * NULL-branch rows (a base change affects them); an ALL caller with no
   * branch selected sees everything.
   */
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<PriceHistoryListResult>;
}
