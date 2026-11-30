/**
 * Branch price override wire shapes (Android: HargaOutlet).
 *
 * The effective price of a service in a branch is
 * `branch_service_prices.price ?? services.price`. Money is a string on the
 * wire, always.
 */

/** One override row — the branch's own price for one service. */
export interface BranchPriceView {
  id: number;
  branchId: number;
  serviceId: number;
  price: string;
  updatedAt: string;
}

export interface BranchPriceListResult {
  items: BranchPriceView[];
  total: number;
}

/**
 * One row of the RESOLVED price list: every ACTIVE service with the effective
 * price for the branch. This is the kasir screen's one-call price list — the
 * client never has to merge the catalogue and the overrides itself.
 */
export interface ResolvedPriceView {
  serviceId: number;
  code: string;
  name: string;
  unitType: string;
  category: string;
  /** The override when the branch holds one, else the catalogue price. */
  price: string;
  /** The catalogue price, so the client can badge "this branch differs". */
  basePrice: string;
  /** True when the branch overrides the base price. */
  overridden: boolean;
}
