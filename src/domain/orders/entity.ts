/**
 * Wire shapes for the order module.
 *
 * MONEY IS A STRING ON THE WIRE, ALWAYS. A DECIMAL column comes back from the
 * driver as an object whose JSON form depends on the adapter, and a float
 * round-trip through JavaScript is exactly how 25000 becomes 24999.999999999996
 * on a printed receipt. Every amount below is the string form of the stored
 * DECIMAL, with two decimal places.
 *
 * QUANTITY IS ALSO A STRING: a weight service sells 2.5 kg and 0.25 kg, and
 * `2.5` as a JS number is not the same value as `2.500` as a DECIMAL(10,3).
 */

export type OrderStatus = 'RECEIVED' | 'PROCESSING' | 'DONE' | 'PICKED_UP' | 'CANCELLED';

/**
 * The time-of-day window promised for a pickup, printed on the nota.
 *
 * Three named windows rather than a clock time: the shop promises "morning /
 * afternoon / evening", not an hour it cannot keep. Always travels as a PAIR
 * with `pickupDate` — half a promise is refused by the payload schema.
 */
export const PICKUP_SLOTS = ['PAGI', 'SORE', 'MALAM'] as const;

export type PickupSlot = (typeof PICKUP_SLOTS)[number];

/**
 * The `?payment=` filter on GET /api/orders — a nota's MONEY state, which is not
 * the same axis as `status`.
 *
 * `status` is where the laundry is (RECEIVED → PROCESSING → DONE → PICKED_UP);
 * `payment` is whether the money is in. A nota can be PICKED_UP and still owed
 * (a piutang), so the two filters are independent and may be combined.
 *
 *   all      every nota (default) — no filter at all
 *   pending  bbAmount > 0: money still owed. What the "Pending" tab lists.
 *   paid     bbAmount <= 0: nothing owed.
 *
 * A CANCELLED nota is in NEITHER bucket: the wash was voided, so it is not a
 * debt to collect and it was not paid either. Read those with ?status=CANCELLED.
 */
export const ORDER_PAYMENT_FILTERS = ['all', 'pending', 'paid'] as const;

export type OrderPaymentFilter = (typeof ORDER_PAYMENT_FILTERS)[number];

export type PaymentMethod = 'CASH' | 'QRIS';

/** One line on a nota — always a service (Wave 5: an ITEM-category service IS the accessory sale). */
export interface OrderItemView {
  id: number;
  serviceId: number;
  /** Snapshot of the catalogue name at order time. */
  name: string;
  /**
   * The unit the line is sold in: `KG`, `LOAD`, `COIN`, `JERIGEN`, `PIECE`.
   *
   * Joined from the service rather than snapshotted, because it is only ever a
   * LABEL on paper. `qty` on its own is ambiguous — `"2.5"` is two and a half
   * kilos on one line and two and a half loads on another, and a printed nota
   * has to say which. Null when the service row is gone, so the printer falls
   * back to printing the bare number instead of failing.
   */
  unitType: string | null;
  qty: string;
  unitPrice: string;
  /**
   * The line price BEFORE any discount (qty x unitPrice) — the SAME meaning
   * `subtotal` carries at the nota level, so the two levels add up:
   * `SUM(items.subtotal) = orders.subtotal`.
   *
   * It used to hold the NET here while `orders.subtotal` held the GROSS, and
   * that collision cost real money on the counter: a till that printed
   * `subtotal` beside `discountAmount` and subtracted them cut the promo twice
   * (30.000 line with a 10.000 reward printed as 20.000 - 10.000 = 10.000)
   * while the server had charged 20.000. One name, one meaning, on both levels.
   *
   * What the customer actually pays for the line is `netAmount`.
   */
  subtotal: string;
  /** The line price BEFORE any discount (qty x unitPrice). Alias of `subtotal`. */
  grossAmount: string;
  /**
   * Everything taken off this line: the catalogue promo that won it plus the
   * member LOAD reward, when one landed here.
   */
  discountAmount: string;
  /**
   * The LOAD reward's label (`POTONGAN LOAD KE-<n>`), or null when this line
   * carries no reward. A receipt prints it as the reason for the cut; the
   * catalogue promo has no per-line label.
   */
  discountLabel: string | null;
  /** Gross minus every discount on the line. This is the amount a payment must
   *  name to settle it. */
  netAmount: string;
  /** True once money has been allocated to this line. */
  settled: boolean;
  /** ISO timestamp of settlement, null while the line is unpaid. */
  settledAt: string | null;
  /**
   * The line printed as PAID, ready to render: `LUNAS 08/12 22:46` once the
   * line has been paid for, null while it is still open.
   *
   * A nota is often paid in two visits — the soap at drop-off, the wash at
   * pickup — and the till that collects the rest has to see WHICH lines the
   * earlier visit already paid for. Without this the second visit has no way to
   * tell a paid line from an open one and bills the soap again. The stamp is
   * formatted server-side in Asia/Jakarta so a phone with a wrong clock cannot
   * print a different hour than the one the money was filed under.
   */
  settlementLabel: string | null;
  /**
   * Position of this line on the printed nota. Written from the request array
   * order at create time, so a reprint months later lists the lines the way the
   * cashier entered them instead of relying on insertion ids.
   */
  sortOrder: number;
  notes: string | null;
}

/**
 * One line of a PRICED CART (`POST /api/orders/preview`), before any nota exists.
 *
 * Deliberately mirrors `OrderItemView` minus the persisted ids, and with the
 * same field NAMES, so the Android till renders a cart line and a nota line with
 * ONE renderer: the preview is not a different document from the receipt, it is
 * the receipt before it was written. A second vocabulary here would mean the
 * cashier's cart and the customer's paper could disagree about what a field
 * means while both look right.
 *
 * The three money fields that matter at the counter, in the order a receipt
 * prints them:
 *
 *   - `subtotal` / `grossAmount` are the line price BEFORE any discount, and
 *     they mean the same thing here as at the nota level, so
 *     `SUM(items.subtotal) = subtotal` holds;
 *   - `discountAmount` is what came off this line, named by `discountLabel` when
 *     the member LOAD reward landed here (`POTONGAN LOAD KE-<n>`) — the ONLY way
 *     the till can explain to the customer why a load came out cheaper than the
 *     price list;
 *   - `netAmount` is what the customer actually pays for the line:
 *     `subtotal - discountAmount`. Summed over the lines it equals `total`.
 *
 * NEVER subtract `discountAmount` from a `netAmount`, and never subtract the
 * nota-level `discount` from a line that is already net — that is the same promo
 * counted twice.
 */
export interface NotaPreviewLine {
  serviceId: number;
  name: string;
  /** `KG`, `LOAD`, `COIN`, `JERIGEN`, `PIECE` — joined from the service, as on a nota line. */
  unitType: string | null;
  qty: string;
  unitPrice: string;
  /** The line price BEFORE any discount: `grossAmount` (`qty x unitPrice`). */
  subtotal: string;
  /** The line price BEFORE any discount (qty x unitPrice). Alias of `subtotal`. */
  grossAmount: string;
  /** Everything taken off this line: catalogue promo + the member LOAD reward. */
  discountAmount: string;
  /** The LOAD reward's label, or null when this line carries no reward. */
  discountLabel: string | null;
  /** Gross minus every discount on the line — the amount a payment must name. */
  netAmount: string;
  /** Position the line would take on the printed nota (the request array order). */
  sortOrder: number;
  notes: string | null;
  /**
   * Echo of what the cashier ticked ("bayar sekarang") for this line. A preview
   * must not invent or drop it: the till draws the checkbox from the same state
   * it sent, and a silently-flipped flag would make the screen disagree with
   * the request that produced the numbers beside it.
   */
  settle: boolean;
}

/**
 * A cart, priced and validated exactly as `POST /api/orders` would price and
 * validate it — but with nothing written.
 *
 * WHY THIS EXISTS: the member LOAD reward is decided SERVER-SIDE from the
 * ledger (how many loads this customer has paid for, how many rewards they have
 * already spent) and lands on ONE cart line the server picks. A till cannot
 * compute it, and until this route existed it did not try: it quoted the full
 * price, took the cash, and then `POST /api/orders` answered 400 "the payments
 * add up to X but the nota totals Y" — with the customer already holding out
 * the money. This payload is the answer the cashier shows BEFORE any cash moves.
 *
 * It is NOT a reservation. The counters are re-derived and the customer row
 * locked inside the create transaction, so another till can spend the reward
 * between a preview and a create; a 400 there means "preview again", never
 * "retry the same body".
 */
export interface NotaPreviewView {
  /** The shop the nota would belong to, for the header the till prints. */
  branch: {
    id: number;
    code: string;
    name: string;
    address: string | null;
    phone: string | null;
  } | null;
  shiftId: number;
  /** Display name of the covering shift (`PAGI`, `SORE`, ...). */
  shiftName: string;
  businessDate: string;
  customer: {
    /**
     * Null for a walk-in. Also null when the cashier ticked "daftar sebagai
     * member" for a walk-in: the row is minted by the create, so at cart time
     * there is no id to report yet — `becomesMember` says it is coming.
     */
    id: number | null;
    name: string;
    code: string | null;
    phone: string | null;
    /** The same frozen snapshot the created nota would carry; null when unknown. */
    address: string | null;
    /**
     * EFFECTIVE membership for this nota: true when the customer already is a
     * member, or when the cashier ticked `becomeMember` (which unlocks the LOAD
     * reward in this same nota). Not the stored flag — see `becomesMember` for
     * that distinction.
     */
    isMember: boolean;
    /** True when this nota would promote/create the member row. */
    becomesMember: boolean;
  };
  items: NotaPreviewLine[];
  /** GROSS sum of the lines: `SUM(items.subtotal)`. */
  subtotal: string;
  /** Everything taken off the nota: line promos + the member LOAD reward. */
  discount: string;
  /** What the customer owes: `subtotal - discount`, which is also `SUM(items.netAmount)`. */
  total: string;
  /** The money the request carried, already checked against `total`. */
  paidAmount: string;
  /** Still owed: `total - paidAmount`. */
  bbAmount: string;
  /**
   * The member LOAD promo, as it would apply to THIS cart. Null when the promo
   * is off, the settings row is missing, or the nota points at no customer —
   * the same three reasons the create path writes no reward.
   */
  loadPromo: {
    isActive: boolean;
    /** The operator threshold B: `paidLoadsBefore` paid loads unlock the next one. */
    paidLoadsBefore: number;
    /** The fixed nominal from the settings row. */
    rewardAmount: string;
    /** SUM(qty) over this customer's LOAD lines on non-cancelled notas, before this cart. */
    totalLoads: number;
    /** Rewards already spent, counted before this cart. */
    rewardsUsed: number;
    /** Rewards this customer can still spend, counted BEFORE this cart. */
    rewardsAvailable: number;
    /**
     * The reward landing on THIS cart, `"0.00"` when none does. Capped at the
     * chosen line's balance, with the residue forfeited — exactly what the
     * create will write.
     */
    applied: string;
    /** The label the chosen line will print (`POTONGAN LOAD KE-<n>`), null when none. */
    discountLabel: string | null;
    /** SUM(qty) over LOAD lines in THIS cart — 0 means no line can take a reward. */
    loadsInCart: number;
  } | null;
  /**
   * Things the cashier should know before taking the money, in plain language.
   * Kept to the cases where the answer is correct but surprising: a reward that
   * cannot land, and a reward that will not be there next time.
   */
  warnings: string[];
}

/** Money received against a nota. */
export interface PaymentView {
  id: number;
  method: PaymentMethod;
  /** The part applied to the order. This is what the cash drawer reconciles. */
  amount: string;
  /** CASH only: what the customer handed over. */
  tenderedAmount: string | null;
  /** CASH only: the kembalian, computed by the server. */
  changeAmount: string | null;
  reference: string | null;
  shiftId: number;
  receivedById: number | null;
  /**
   * Display name of the cashier who took this money. Null when the payment row
   * has no `receivedById`, or when that account has since been deleted — the
   * id stays the durable link, the name is a convenience for the printed nota.
   */
  receivedByName: string | null;
  paidAt: string;
}

export interface OrderView {
  id: number;
  branchId: number;
  /**
   * The shop the nota belongs to, carried on every order read.
   *
   * A printed nota is not a separate document from the row the list shows — the
   * header (name, address, phone) is the same data. Putting it here is what
   * makes `POST /api/orders` answer with something the till can print straight
   * away, instead of taking cash and then spending a second round-trip on
   * `GET /:id/receipt` to learn the shop's own name.
   */
  branch: {
    id: number;
    code: string;
    name: string;
    address: string | null;
    phone: string | null;
  };
  code: string;
  businessDate: string;
  shiftId: number;
  /** Display name of the covering shift (`PAGI`, `SORE`, ...), printed on the nota. */
  shiftName: string;
  customerId: number | null;
  customerName: string;
  /** Member code (`CUST-NNN`) of the linked customer, null on a walk-in. */
  customerCode: string | null;
  /** Snapshot of the number to WhatsApp: the customer's number at order time, or one typed in for a walk-in. */
  customerPhone: string | null;
  /**
   * Snapshot of the delivery/pickup address: the customer's address at order
   * time, or one the cashier typed in for a walk-in. Frozen on the nota, so a
   * later edit to the customer master never rewrites an already-printed slip.
   */
  customerAddress: string | null;
  /**
   * Jumlah potong pakaian yang akan dicuci — a receipt-time SNAPSHOT of the
   * piece count, printed on the nota and summed in the reports. NOT derived
   * from the items: lines are service units (KG/SASET), so no line arithmetic
   * can produce a garment count. 0 = the kasir did not count (nota lama).
   */
  garmentCount: number;
  /**
   * The promised pickup day as `YYYY-MM-DD` in Asia/Jakarta, printed on the
   * nota. Null when no schedule was agreed — always null together with
   * `pickupSlot`, because the API accepts the pair all-or-nothing.
   */
  pickupDate: string | null;
  /**
   * The promised time-of-day window the customer was told: `PAGI`, `SORE` or
   * `MALAM`. Deliberately a named window, not a clock time. Null when no
   * schedule was agreed.
   */
  pickupSlot: PickupSlot | null;
  /**
   * The exact clock time the shop promised, `HH:MM` (e.g. `15:30`), printed on
   * the nota right after the slot. Null when the shop promised a window but no
   * hour — the common case, and the only case before this field existed. Never
   * set without `pickupDate` and `pickupSlot`: the payload schema refuses an
   * hour with no day, because the nota could not print a schedule from it.
   */
  pickupTime: string | null;
  /**
   * The pickup promise as the PRINT TEXT the nota carries, e.g. `14 Des, Sore`
   * or `14 Des, Sore 15:30` when an hour was agreed — the same idea as
   * `settlementLabel`: the server formats what goes on paper, so the device
   * never re-derives an Indonesian month name or the slot's display spelling.
   * Null exactly when `pickupDate` is null.
   */
  pickupLabel: string | null;
  status: OrderStatus;
  /** Wave 7: true when this nota was written as a redeemed loyalty slot. */
  isFree: boolean;
  receivedAt: string;
  promisedAt: string | null;
  finishedAt: string | null;
  pickedUpAt: string | null;
  subtotal: string;
  discount: string;
  total: string;
  paidAmount: string;
  /** Piutang: `total - paidAmount`, maintained by the server. */
  bbAmount: string;
  /**
   * Cash the customer handed over, summed over CASH payments. This is NOT
   * `paidAmount`: that one is the money APPLIED to the bill. Null when the nota
   * has no CASH payment, because a QRIS-only nota never had change to print.
   */
  tenderedAmount: string | null;
  /** Change handed back, summed over CASH payments. Null when the nota has no CASH payment. */
  changeAmount: string | null;
  notes: string | null;
  createdById: number | null;
  /** Display name of the cashier who wrote the nota. Null when the account is gone. */
  cashierName: string | null;
  items: OrderItemView[];
  payments: PaymentView[];
  /**
   * The nota split by what has been paid and what has not, so a second visit
   * does not have to filter `items[]` and re-add the money to know what to
   * collect.
   *
   * `openItemIds` and `openAmount` are the two values a final settlement needs:
   * `POST /api/orders/:id/payments` with `itemIds: openItemIds` and
   * `amount: openAmount` settles the remaining lines exactly, and the sum guard
   * on that route cannot be tripped by a client that computed the total itself.
   *
   * `settledAmount` counts lines, `paidAmount` counts money received. They agree
   * on a normal nota; they differ only on one carrying a MANUAL nota-level
   * discount, which is not allocated to any line, so on such a nota the settled
   * lines add up to more than the money actually taken.
   */
  settlement: {
    /** `SUM(netAmount)` over the lines already paid for. */
    settledAmount: string;
    /** `SUM(netAmount)` over the lines still open — what the final settlement collects. */
    openAmount: string;
    /** Ids of the open lines, in printed order. */
    openItemIds: number[];
    settledLines: number;
    openLines: number;
  };
}

export interface OrderListResult {
  items: OrderView[];
  total: number;
}

/**
 * A receipt as DATA, not as a rendered document.
 *
 * The Android client renders and prints this (ESC/POS over Bluetooth), so the
 * back end never has to know a paper width. Everything a printed nota needs is
 * here in one payload: shop identity, the lines, the totals, the money taken,
 * and what is still owed.
 */
export interface ReceiptView {
  branch: {
    id: number;
    code: string;
    name: string;
    address: string | null;
    phone: string | null;
  };
  customer: {
    id: number;
    code: string;
    name: string;
    phone: string | null;
    /** The same frozen snapshot as `order.customerAddress`; null when unknown. */
    address: string | null;
  } | null;
  order: OrderView;
  balance: {
    total: string;
    paid: string;
    /** Still owed. `"0.00"` on a fully paid nota. */
    remaining: string;
    fullyPaid: boolean;
  };
  printedAt: string;
}
