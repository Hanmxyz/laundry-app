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

export type PaymentMethod = 'CASH' | 'QRIS';

/** One line on a nota — always a service (Wave 5: an ITEM-category service IS the accessory sale). */
export interface OrderItemView {
  id: number;
  serviceId: number;
  /** Snapshot of the catalogue name at order time. */
  name: string;
  qty: string;
  unitPrice: string;
  /**
   * The NET the customer pays for THIS line: `grossAmount - discountAmount`.
   * Summed over the lines it equals `orders.total` on every nota the POS writes,
   * which is the invariant a per-item settlement screen is built on. The one
   * exception is a MANUAL nota-level discount (`POST /api/orders` `discount`):
   * it is not allocated to any line, so the line sum then exceeds `total` by
   * exactly that amount.
   */
  subtotal: string;
  /** The line price BEFORE any discount (qty x unitPrice). */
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
  notes: string | null;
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
  code: string;
  businessDate: string;
  shiftId: number;
  customerId: number | null;
  customerName: string;
  /** Snapshot of the number to WhatsApp: the customer's number at order time, or one typed in for a walk-in. */
  customerPhone: string | null;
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
