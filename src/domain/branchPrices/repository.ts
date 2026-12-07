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
   * Switch the branch's availability flag for one service.
   *
   * Turning a service OFF creates the row when the branch never priced it,
   * carrying the catalogue price so the effective price does not move as a
   * side effect of an availability decision. Turning it ON never creates a
   * row: a missing row already means "active", and writing one would only add
   * noise to the override list.
   */
  setActive(input: SetBranchActiveInput): Promise<void>;

  /** One resolved row — the response shape of a status toggle. */
  resolvedOne(branchId: number, serviceId: number): Promise<ResolvedPriceView | null>;

  /**
   * The RESOLVED price list for a branch: `price = override ?? base`, one row
   * per service. `includeInactive` widens the set to services that are not
   * sellable here — retired centrally OR switched off by this branch — each
   * flagged, because the Harga Outlet screen must be able to show what it
   * turned off. Off by default, because the kasir list must not offer a
   * service the shop no longer sells.
   */
  listResolved(branchId: number, options?: { includeInactive?: boolean }): Promise<ResolvedPriceView[]>;
}

export interface SetBranchActiveInput {
  branchId: number;
  serviceId: number;
  isActive: boolean;
  /** Catalogue price, used when switching off a service the branch never priced. */
  basePrice: string;
  updatedBy: number | null;
}
