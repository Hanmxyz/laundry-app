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

/** One line on a nota: a service (cucian) or a product (accessory sale). */
export interface OrderItemView {
  id: number;
  /** Which catalogue the line came from. Derived, never sent by the client. */
  kind: 'SERVICE' | 'PRODUCT';
  serviceId: number | null;
  productId: number | null;
  /** Snapshot of the catalogue name at order time. */
  name: string;
  qty: string;
  unitPrice: string;
  subtotal: string;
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
  status: OrderStatus;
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
  notes: string | null;
  createdById: number | null;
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
