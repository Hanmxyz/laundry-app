/**
 * Persistence contract for orders and the money received against them.
 *
 * Payments live in this contract rather than in a module of their own because a
 * payment and the order balance it changes must commit or fail together. A
 * separate repository would need a transaction that spans two abstractions, and
 * the first thing to break would be the `bb_amount = total - paid_amount`
 * invariant.
 *
 * Every method that takes a `scope` is tenant-filtered in the implementation, so
 * a cross-tenant id comes back as `null` (-> 404) instead of leaking a row.
 */
import { PaginationParams } from '../../utils/pagination';
import {
  NotaPreviewView,
  OrderListResult,
  OrderStatus,
  OrderView,
  PaymentMethod,
  ReceiptView,
  PickupSlot,
} from './entity';

export interface CreateOrderItemInput {
  serviceId: number;
  /** Decimal string, already shape-checked by the validation layer. */
  qty: string;
  /** Optional; when present it must match the catalogue price. */
  unitPrice?: string;
  notes?: string;
  /**
   * Settle THIS line with the money sent in the same request. All-or-nothing per
   * line: the nota's payments must equal the sum of the flagged lines' net
   * amounts exactly. Forbidden on a loyalty free nota, which owes nothing.
   */
  settle?: boolean;
}

export interface CreateOrderPaymentInput {
  method: PaymentMethod;
  amount: string;
  /** CASH only. */
  tenderedAmount?: string;
  reference?: string;
}

export interface CreateOrderInput {
  /** From the session, never from the payload. */
  branchId: number;
  customerId: number | null;
  /** Used when `customerId` is null, and as the printed name otherwise. */
  customerName: string | null;
  /**
   * Normalised `08xx` snapshot of the number to WhatsApp. Null when unknown; the
   * repository fills it from the registered customer when the client omitted it.
   */
  customerPhone: string | null;
  /**
   * Snapshot of the delivery/pickup address printed on the nota. Null when
   * unknown; the repository fills it from the registered customer when the
   * client omitted it.
   */
  customerAddress: string | null;
  /**
   * Whole pieces of clothing the cashier counted at receipt, 0..999.
   * Written verbatim from the payload (`?? 0`); a header snapshot, never
   * derived from the lines.
   */
  garmentCount: number;
  /**
   * The promised pickup day, as a Date at UTC midnight for the `@db.Date`
   * column. Null when no schedule was agreed; always paired with `pickupSlot`.
   */
  pickupDate: Date | null;
  /** The promised time-of-day window. Null exactly when `pickupDate` is null. */
  pickupSlot: PickupSlot | null;
  /**
   * The promised clock time, as the Date a `@db.Time(0)` column expects
   * (`1970-01-01T15:30:00.000Z`). Null when the shop promised only a window.
   */
  pickupTime: Date | null;
  promisedAt: Date | null;
  /** Decimal string; `"0"` when the nota carries no discount. */
  discount: string;
  notes: string | null;
  items: CreateOrderItemInput[];
  /** Money taken at the counter, applied inside the same transaction. */
  payments: CreateOrderPaymentInput[];
  /** `YYYY-MM-DD` in Asia/Jakarta, computed by the usecase. */
  businessDate: string;
  /** The shift TEMPLATE the server resolved for the write time. */
  shiftId: number;
  createdById: number | null;
  /**
   * Wave 7: true when this nota redeems a loyalty free slot. The repository
   * then computes the slot balance INSIDE the transaction, prices every line
   * at 0 and stamps the order LUNAS + isFree = true.
   */
  useFree: boolean;
  /**
   * Wave 11: the membership checkbox on the order form. With `customerId`
   * null the repository auto-creates a MEMBER row for the walk-in (next free
   * `CUST-<NNN>` code in-branch) and links the nota to it; with a
   * `customerId` it flips that customer's `isMember` to true. Either way the
   * change commits with the nota — there is no half-created member.
   */
  becomeMember: boolean;
}

export interface ApplyPaymentInput {
  branchId: number;
  orderId: number;
  method: PaymentMethod;
  amount: string;
  tenderedAmount?: string;
  reference?: string;
  /** The shift TEMPLATE the server resolved for the payment time. */
  shiftId: number;
  receivedById: number | null;
  /**
   * The lines this payment buys. Omitted = the money goes to the nota balance
   * as it always has. Present = every id must belong to the nota, still be
   * unsettled, and their net amounts must add up to `amount` EXACTLY.
   */
  itemIds?: number[];
}

export interface UpdateStatusInput {
  branchId: number;
  orderId: number;
  status: OrderStatus;
  /** Appended to the order note when a cancellation needs a reason. */
  note?: string;
  actorId: number | null;
}

export interface OrderRepository {
  /** Scoped list. `?status=`, `?customerId=`, `?from=`, `?to=` narrow it. */
  list(params: PaginationParams, scope: Record<string, unknown>): Promise<OrderListResult>;

  /** Detail with lines and payments. Outside the caller's scope -> null (404). */
  findByIdScoped(id: number, scope: Record<string, unknown>): Promise<OrderView | null>;

  /**
   * Write the nota in ONE transaction: allocate the daily sequence, snapshot the
   * catalogue prices, deduct stock-tracked ITEM lines with a SALE movement per
   * service, append the auto-JUAL coin movement for coin-dispensing lines, and
   * apply any money taken at the counter.
   *
   * The transaction is the point. A nota that exists while its accessory sale
   * never left the shelf would make the next opname blame the cashier for stock
   * that was legitimately sold.
   */
  create(input: CreateOrderInput): Promise<OrderView>;

  /**
   * Price the same input WITHOUT writing anything, for the till's cart screen.
   *
   * Read-only by contract: no order, no customer, no payment, no stock or coin
   * movement, and no daily sequence consumed. It runs the full validation and the
   * full money path of `create`, so a cart that would be refused is refused here
   * too — and the totals it returns are the totals the following create will
   * charge, including the member LOAD reward the client cannot compute.
   *
   * Not a reservation: the reward counters are re-read (and the customer row
   * locked) inside the create transaction, so another till can spend the reward in
   * between. A 400 on the create after a successful preview means "preview again".
   */
  preview(input: CreateOrderInput): Promise<NotaPreviewView>;

  /**
   * Apply money to an existing nota.
   *
   * Refuses (400) when the amount exceeds the remaining balance and (409) when
   * no shift template covers the current time — the payment must be attributable
   * to a shift window.
   */
  applyPayment(input: ApplyPaymentInput): Promise<OrderView>;

  /**
   * Move the order through its lifecycle. Returns `null` when the order is not in
   * scope; throws `ConflictError` for an illegal transition and for cancelling a
   * nota that has already taken money.
   */
  updateStatus(input: UpdateStatusInput): Promise<OrderView | null>;

  /** Orders with an outstanding balance (`bb_amount > 0`), newest first. */
  listReceivables(params: PaginationParams, scope: Record<string, unknown>): Promise<OrderListResult>;

  /** Everything a printed nota needs, in one payload. */
  findReceiptScoped(id: number, scope: Record<string, unknown>): Promise<ReceiptView | null>;
}
