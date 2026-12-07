/**
 * Branch price override wire shapes (Android: HargaOutlet).
 *
 * The effective price of a service in a branch is
 * `branch_service_prices.price ?? services.price`. Money is a string on the
 * wire, always.
 */

/**
 * One override row — the branch's own price for one service.
 *
 * The service identity travels WITH the row. An override is keyed by
 * `serviceId`, and a client that had to look the id up in a second call would
 * render a nameless row for every service the other call filters out (a
 * retired service is exactly the case: it is absent from the resolved list,
 * so its override became an orphan the branch could neither see nor name).
 */
export interface BranchPriceView {
  id: number;
  branchId: number;
  serviceId: number;
  price: string;
  updatedAt: string;
  /** Service identity, so the override list is self-describing. */
  code: string;
  name: string;
  unitType: string;
  /** The catalogue price, i.e. what this branch would charge without the override. */
  basePrice: string;
  /** False when the service is retired CENTRALLY. The override is still live, not deleted. */
  isActive: boolean;
  /** This branch's own availability flag. False = the branch does not sell it. */
  branchActive: boolean;
}

export interface BranchPriceListResult {
  items: BranchPriceView[];
  total: number;
}

/**
 * One row of the RESOLVED price list: every service with the effective price
 * for the branch. This is the kasir screen's one-call price list — the client
 * never has to merge the catalogue and the overrides itself.
 *
 * `isActive` is ALWAYS present. The default call returns only active services,
 * so a kasir cannot sell a retired one by accident; `?includeInactive=true`
 * adds the retired rows (flagged) because the Harga Outlet screen needs them —
 * an override on a retired service is still a live number, and a list that
 * hides it leaves the branch unable to review what it once set.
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
  /**
   * EFFECTIVE availability in this branch: the central flag AND the branch's
   * own flag. This is the number a POS must gate on — a service the central
   * office still offers but this branch switched off is NOT sellable here.
   */
  isActive: boolean;
  /** The central catalogue flag, unchanged by branch decisions. */
  globallyActive: boolean;
  /** True when THIS branch switched the service off (central still offers it). */
  disabledByBranch: boolean;
  /**
   * Who the service BELONGS to. `false` = a central catalogue row, offered to
   * every branch. `true` = this branch's own private line, sellable here and
   * nowhere else. The client needs this to label the row (and to explain why a
   * sibling branch does not have it), without re-deriving ownership from ids.
   */
  branchOwned: boolean;
}
