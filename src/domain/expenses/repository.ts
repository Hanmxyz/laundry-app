/**
 * Persistence contract for expenses (Android: Pengeluaran).
 */
import { PaginationParams } from '../../utils/pagination';
import { ExpenseKind, ExpenseListResult, ExpenseStatus, ExpenseView } from './entity';

/** One purchased line of a RESTOCK expense, as the client sent it. */
export interface CreateExpenseItemInput {
  serviceId: number;
  quantity: number;
  /**
   * Per-unit price mode. Exactly one of unitCost/totalCost is set — the
   * validation layer enforces the exclusivity before this type is built.
   */
  unitCost?: string;
  /**
   * Line-total price mode: the money the supplier receipt says for the whole
   * line. Exactly one of unitCost/totalCost is set.
   */
  totalCost?: string;
}

export interface CreateExpenseInput {
  branchId: number;
  kind: ExpenseKind;
  category: string;
  /**
   * For OPERATIONAL: the client's amount. For RESTOCK: the total DERIVED from
   * `items` by `computeRestockAmount` — never a client value.
   */
  amount: string;
  note: string | null;
  recordedBy: number | null;
  /** RESTOCK only. One row per service; the serviceId is unique per expense. */
  items?: ReadonlyArray<CreateExpenseItemInput>;
}

/**
 * The subset of a service a restock line has to be checked against.
 *
 * `branchId === null` means the GLOBAL central-office catalogue row, which every
 * branch may buy. A non-null value is that branch's own private ITEM.
 */
export interface RestockServiceInfo {
  id: number;
  code: string;
  name: string;
  unitType: string;
  tracksStock: boolean;
  isActive: boolean;
  branchId: number | null;
}

export interface ExpenseRepository {
  /** Scoped, paginated list. `?from=`, `?to=`, `?category=`, `?status=`, `?kind=` narrow it. */
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<ExpenseListResult>;

  /** Scoped detail; outside the caller's scope -> null (404). */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ExpenseView | null>;

  /**
   * Insert the expense, its restock lines and the matching stock movements in
   * ONE transaction. A RESTOCK therefore can never leave money recorded with
   * no stock behind it.
   */
  create(input: CreateExpenseInput): Promise<ExpenseView>;

  /**
   * Soft delete / re-activate. Returns null outside the caller's scope.
   *
   * For a RESTOCK expense a real status change also reverses (or re-applies)
   * the shelf movement, in the same transaction. `actorId` is stamped on the
   * reversal movement rows so the stock ledger names who voided it.
   */
  setStatus(
    id: number,
    branchId: number,
    status: ExpenseStatus,
    actorId: number | null
  ): Promise<ExpenseView | null>;

  /**
   * Look up the services named by a restock payload, restricted to what the
   * branch may actually buy: the GLOBAL catalogue plus its own private rows.
   * A service that is missing from the result is either unknown or belongs to
   * another branch — the caller reports both the same way.
   */
  findRestockServices(branchId: number, serviceIds: readonly number[]): Promise<RestockServiceInfo[]>;
}
