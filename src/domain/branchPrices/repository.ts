/**
 * Persistence contract for branch price overrides (Android: HargaOutlet).
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/branchPriceRepository.ts`, so a usecase never sees Prisma.
 */
import { BranchPriceListResult, BranchPriceView, ResolvedPriceView } from './entity';

export interface UpsertBranchPriceInput {
  branchId: number;
  serviceId: number;
  /** Decimal string, shape-checked by the validation layer. */
  price: string;
  updatedBy: number | null;
}

export interface BranchPriceRepository {
  /** The branch's override rows only (scoped by the HTTP layer). */
  listByBranch(branchId: number): Promise<BranchPriceListResult>;

  /** Insert or replace the branch's override for one service. */
  upsert(input: UpsertBranchPriceInput): Promise<BranchPriceView>;

  /**
   * The RESOLVED price list for a branch: every ACTIVE service with
   * `price = override ?? base`. One call so the kasir screen never has to
   * merge the catalogue and the overrides itself.
   */
  listResolved(branchId: number): Promise<ResolvedPriceView[]>;
}
