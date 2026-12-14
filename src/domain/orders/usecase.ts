/**
 * Order usecases.
 *
 * The rules that live here are the ones that must be true regardless of which
 * HTTP route reached them: the branch comes from the session, a nota cannot be
 * written outside a shift, money may never exceed the remaining balance, and an
 * order only moves along its lifecycle chain.
 *
 * Everything that needs the database row lives in the repository's transaction —
 * a balance check outside the transaction it protects is not a check.
 */
import { NotFoundError, ValidationError, ConflictError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  hhmmToMinutes,
  hhmmToTimeColumn,
  jakartaMinutesOfDay,
  shiftBusinessDate,
} from '../shared/jakarta';
import { compareMoney, sumMoney, subtractMoney } from '../shared/money';
import { normalizeIndonesianPhone } from '../shared/phone';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { shiftTemplateRepository } from '../../data/db/shiftTemplateRepository';
import { NotaPreviewView, OrderListResult, OrderStatus, OrderView, ReceiptView } from './entity';
import {
  ApplyPaymentInput,
  CreateOrderInput,
  OrderRepository,
  UpdateStatusInput,
} from './repository';
import {
  CreateOrderPayload,
  CreatePaymentPayload,
  OrderStatusPayload,
} from './validation';

/**
 * Where an order may go next.
 *
 * RECEIVED -> DONE is allowed because an express service can finish inside one
 * shift; DONE -> PICKED_UP is the only way to reach PICKED_UP, so the hand-over
 * timestamp always exists. PICKED_UP and CANCELLED are terminal: money and stock
 * have already been settled by then, and reopening a closed nota is a
 * correction, not a status change.
 */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  RECEIVED: ['PROCESSING', 'DONE', 'CANCELLED'],
  PROCESSING: ['DONE', 'CANCELLED'],
  DONE: ['PICKED_UP'],
  PICKED_UP: [],
  CANCELLED: [],
};

/** Human-readable form of the chain, for error messages. */
function allowedFrom(status: OrderStatus): string {
  const next = ORDER_TRANSITIONS[status];
  return next.length === 0 ? 'nothing — it is final' : next.join(', ');
}

export class ListOrdersUsecase {
  constructor(private readonly repository: OrderRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<OrderListResult> {
    return this.repository.list(params, scope);
  }
}

export class GetOrderUsecase {
  constructor(private readonly repository: OrderRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<OrderView> {
    const order = await this.repository.findByIdScoped(id, scope);
    if (!order) throw new NotFoundError('Order');
    return order;
  }
}

/**
 * Turn a validated payload into the repository's input — the ONE mapping shared
 * by `create` and `preview`.
 *
 * WHY IT IS SHARED: the shift template and the business date are resolved here,
 * from the wall clock and the branch scope. Two copies of this mapping would
 * eventually disagree — a shift boundary crossed between the two calls, or a
 * branch resolved from a different scope — and the preview would then quote a
 * total belonging to a nota filed under another day, in another drawer's recap.
 * A preview that prices a different nota than the create writes is worse than no
 * preview at all, so both usecases call this and nothing else builds the input.
 *
 * `subject` only shapes the "wrong branch" error message: a preview is not a
 * write, and telling a cashier they cannot WRITE an order when they were merely
 * pricing one would send them to the wrong help desk.
 */
async function resolveInput(
  payload: CreateOrderPayload,
  scope: WriteScope,
  actorId: number | null,
  now: Date,
  subject = 'writing an order'
): Promise<CreateOrderInput> {
  const branchId = requireWriteBranchId(scope, subject);

  // A nota always prints a name. Either the customer row supplies it, or the
  // cashier types it for a walk-in; an order with no name is an order nobody
  // can hand the laundry back to.
  // `== null` on purpose: the form sends `customerId: null` for a walk-in, so
  // a strict `=== undefined` would let a nameless null-customerId nota through
  // this guard and only fail later, inside the transaction.
  if (payload.customerId == null && !payload.customerName) {
    throw new ValidationError(
      'Send customerId for a registered customer, or customerName for a walk-in. ' +
        'Every nota carries a name.'
    );
  }

  // Resolve the shift template server-side: the ACTIVE template whose
  // [start_time, end_time) window contains the current Jakarta wall-clock
  // time. Overlap between ACTIVE templates is forbidden by the CRUD layer,
  // so at most one row matches.
  const minutes = jakartaMinutesOfDay(now);
  const covering = await shiftTemplateRepository.findActiveCovering(branchId, minutes);
  if (covering.length === 0) {
    // The same 409 for a preview as for a create, deliberately: a branch with no
    // covering shift cannot sell at all right now, and the till should learn that
    // while the cart is still on screen rather than after the customer pays.
    throw new ConflictError(
      'No shift covers the current time in this branch. Define a shift template whose window ' +
        'includes now, or activate an existing one.'
    );
  }
  const shift = covering[0];
  const shiftId = shift.id;

  // The business date is the date the SHIFT opened, not today's calendar date: a
  // 22:00-08:00 shift sells across midnight, and stamping the post-midnight half
  // with the next date would file those notas outside the drawer recap of the
  // shift that earned them.
  const businessDate = shiftBusinessDate(
    now,
    hhmmToMinutes(shift.startTime),
    hhmmToMinutes(shift.endTime)
  );

  // The pickup promise is a calendar DAY, so it becomes a Date at UTC midnight —
  // the exact conversion the repository already applies to `businessDate`
  // (see `createOnce`: new Date of the date string plus T00:00:00.000Z). Any
  // other anchor (Jakarta midnight, a local-time parse) would hand MySQL a DATE
  // one day off.
  const pickupDate = payload.pickupDate ? new Date(`${payload.pickupDate}T00:00:00.000Z`) : null;

  // A promise cannot be kept before the laundry was dropped off. The comparison
  // runs on the `YYYY-MM-DD` strings, which sort chronologically, so no clock
  // arithmetic can drag a timezone into a date-only decision. The business date
  // ITSELF is allowed: a same-day express nota is a promise the shop can keep.
  if (payload.pickupDate !== undefined && payload.pickupDate < businessDate) {
    throw new ValidationError(
      'pickupDate cannot be before the nota business date (' +
        businessDate +
        '): the laundry cannot be collected before it was dropped off.'
    );
  }

  return {
    branchId,
    customerId: payload.customerId ?? null,
    customerName: payload.customerName ?? null,
    // Zod has already refused an implausible number, so this is a pure
    // normalisation; an absent/empty value simply means "no phone known".
    customerPhone: payload.customerPhone ? normalizeIndonesianPhone(payload.customerPhone) : null,
    // Same snapshot rule as the phone: an absent/blank address means "no
    // address known", so it becomes null rather than an empty string.
    customerAddress: payload.customerAddress?.trim() ? payload.customerAddress.trim() : null,
    // Garment pieces counted at the counter, or 0 when nobody counted. A
    // header snapshot like the phone: never derived from the lines.
    garmentCount: payload.garmentCount ?? 0,
    pickupDate,
    pickupSlot: payload.pickupSlot ?? null,
    // The exact hour, if the cashier pinned one. Zod already refused a malformed
    // clock and an hour without a day, so this is a pure conversion to the Date
    // a TIME(0) column stores.
    pickupTime: payload.pickupTime ? hhmmToTimeColumn(payload.pickupTime) : null,
    promisedAt: payload.promisedAt ? new Date(payload.promisedAt) : null,
    discount: payload.discount ?? '0',
    notes: payload.notes ?? null,
    items: payload.items.map((item) => ({
      serviceId: item.serviceId,
      qty: item.qty,
      unitPrice: item.unitPrice,
      notes: item.notes,
      // Whether the cashier ticked "bayar sekarang" for this line. Default
      // false, so a client that never sends it keeps the old behaviour.
      settle: item.settle,
    })),
    payments: (payload.payments ?? []).map((payment) => ({
      method: payment.method,
      amount: payment.amount,
      tenderedAmount: payment.tenderedAmount,
      reference: payment.reference,
    })),
    // The business date is the date the SHIFT opened, not today's calendar
    // date: a 22:00-08:00 shift sells across midnight, and stamping the
    // post-midnight half with the next date would file those notas outside
    // the drawer recap of the shift that earned them.
    businessDate,
    shiftId,
    createdById: actorId,
    useFree: payload.useFree === true,
    becomeMember: payload.becomeMember === true,
  };
}

export class CreateOrderUsecase {
  constructor(private readonly repository: OrderRepository) {}

  async execute(
    payload: CreateOrderPayload,
    scope: WriteScope,
    actorId: number | null,
    now: Date = new Date()
  ): Promise<OrderView> {
    return this.repository.create(await resolveInput(payload, scope, actorId, now));
  }
}

/**
 * Price a cart for the till WITHOUT writing anything.
 *
 * Same payload, same shift resolution, same business date, same money path as
 * `CreateOrderUsecase` — only the repository entry point differs (`preview`
 * instead of `create`), and that entry point calls the same `computeNota`. That
 * is the whole design: the number the cashier shows the customer before taking
 * cash is produced by the code that will charge them.
 */
export class PreviewOrderUsecase {
  constructor(private readonly repository: OrderRepository) {}

  async execute(
    payload: CreateOrderPayload,
    scope: WriteScope,
    actorId: number | null,
    now: Date = new Date()
  ): Promise<NotaPreviewView> {
    return this.repository.preview(
      await resolveInput(payload, scope, actorId, now, 'previewing an order')
    );
  }
}

export class ApplyPaymentUsecase {
  constructor(private readonly repository: OrderRepository) {}

  async execute(
    orderId: number,
    payload: CreatePaymentPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<OrderView> {
    const branchId = requireWriteBranchId(scope, 'recording a payment');

    // A payment is stamped with the shift template whose window contains now,
    // exactly like order creation.
    const minutes = jakartaMinutesOfDay(new Date());
    const covering = await shiftTemplateRepository.findActiveCovering(branchId, minutes);
    if (covering.length === 0) {
      throw new ConflictError(
        'No shift covers the current time in this branch. A payment cannot be recorded outside ' +
          'every shift window.'
      );
    }

    const input: ApplyPaymentInput = {
      branchId,
      orderId,
      method: payload.method,
      amount: payload.amount,
      tenderedAmount: payload.tenderedAmount,
      reference: payload.reference,
      shiftId: covering[0].id,
      receivedById: actorId,
      // The lines this payment buys, when the cashier picked them. Absent means
      // the money goes to the nota balance, exactly as before.
      itemIds: payload.itemIds,
    };

    return this.repository.applyPayment(input);
  }
}

export class SetOrderStatusUsecase {
  constructor(private readonly repository: OrderRepository) {}

  async execute(
    orderId: number,
    payload: OrderStatusPayload,
    scope: WriteScope,
    actorId: number | null
  ): Promise<OrderView> {
    const branchId = requireWriteBranchId(scope, 'changing an order status');

    const current = await this.repository.findByIdScoped(orderId, { branchId });
    if (!current) throw new NotFoundError('Order');

    // Checked before the write so the caller gets the reason, not a generic
    // conflict from deeper down.
    if (!ORDER_TRANSITIONS[current.status].includes(payload.status)) {
      throw new ConflictError(
        `An order that is ${current.status} can only move to ${allowedFrom(current.status)}. ` +
          `It cannot jump to ${payload.status}.`
      );
    }

    const input: UpdateStatusInput = {
      branchId,
      orderId,
      status: payload.status,
      note: payload.note,
      actorId,
    };

    const updated = await this.repository.updateStatus(input);
    if (!updated) throw new NotFoundError('Order');
    return updated;
  }
}

export class ListReceivablesUsecase {
  constructor(private readonly repository: OrderRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<OrderListResult> {
    return this.repository.listReceivables(params, scope);
  }
}

export class GetReceiptUsecase {
  constructor(private readonly repository: OrderRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<ReceiptView> {
    const receipt = await this.repository.findReceiptScoped(id, scope);
    if (!receipt) throw new NotFoundError('Order');
    return receipt;
  }
}

/**
 * The remaining balance of an order, as a decimal string.
 *
 * Exported because the payment flow, the receivables list and the receipt all
 * need to agree on it, and three independent subtractions is three chances to
 * disagree.
 */
export function remainingBalance(order: Pick<OrderView, 'total' | 'paidAmount'>): string {
  return subtractMoney(order.total, order.paidAmount);
}

/** True when the money received covers the total. */
export function isFullyPaid(order: Pick<OrderView, 'total' | 'paidAmount'>): boolean {
  return compareMoney(sumMoney([order.paidAmount]), order.total) >= 0;
}
