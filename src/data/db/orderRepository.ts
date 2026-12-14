/**
 * Prisma implementation of the order repository.
 *
 * This is where the money arithmetic, the stock deduction and the daily receipt
 * sequence all happen INSIDE one transaction. The usecase layer decides whether a
 * request is allowed; this layer decides whether the numbers add up.
 *
 * Two rules are enforced by the database as well as here, on purpose:
 *
 *   - `bb_amount = total - paid_amount` and `total = subtotal - discount` are
 *     CHECK constraints, so a bug in this file fails loudly instead of storing a
 *     nota that does not add up;
 *   - `(branch_id, business_date, daily_seq)` is unique, so two devices minting
 *     the same receipt number collide at the index and the write is retried
 *     rather than silently duplicated.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { loyaltyCounters } from './loyaltyRepository';
import { CUSTOMER_CODE_ATTEMPTS, nextCustomerCode } from './customerCode';
import { loadPromoCounters } from './loadPromoRepository';
import { rewardsAvailableOf } from '../../domain/loadPromo/usecase';
import { planLoadReward } from '../../domain/orders/loadPromoReward';
import {
  NotaPreviewLine,
  NotaPreviewView,
  OrderItemView,
  OrderListResult,
  OrderStatus,
  OrderView,
  PaymentMethod,
  PaymentView,
  PickupSlot,
  ReceiptView,
} from '../../domain/orders/entity';
import {
  ApplyPaymentInput,
  CreateOrderInput,
  OrderRepository,
  UpdateStatusInput,
} from '../../domain/orders/repository';
import {
  compareMoney,
  fromCents,
  lineSubtotal,
  subtractMoney,
  sumMoney,
  toCents,
  toThousandths,
} from '../../domain/shared/money';
import { resolveLinePrice, ResolvablePromo } from '../../domain/orders/priceResolver';
import { jakartaStamp, timeColumnToHhmm } from '../../domain/shared/jakarta';
import { pickupLabel } from '../../domain/orders/pickupLabel';
import { PaginationParams } from '../../utils/pagination';

/**
 * Everything one nota is rendered from, loaded in a single shot.
 *
 * `branch`, `shift` and `customer` are included on EVERY read, not only on the
 * receipt route. A printed nota is not a separate document from the row the
 * list shows: the header (shop name, address, phone), the shift label and the
 * member code are the same data. Carrying them here is what lets
 * `POST /api/orders` answer with something the till can print immediately,
 * instead of taking the customer's cash and then spending a second round-trip
 * on `GET /:id/receipt` just to learn the shop's own name — a round-trip that
 * is most likely to fail at the exact moment the money has already changed
 * hands.
 *
 * `items.service.unitType` is joined rather than snapshotted because it is only
 * ever a LABEL on paper: `qty` alone cannot tell "2.5 kg" from "2.5 loads".
 */
const WITH_RELATIONS = {
  items: {
    include: { service: { select: { unitType: true } } },
    // The nota prints the lines in the order the cashier typed them. Sorting
    // here, not in the client, keeps the paper and the API in the same order.
    // `sortOrder` is written on every new line, so no secondary key is needed.
    orderBy: { sortOrder: 'asc' },
  },
  payments: { orderBy: { id: 'asc' } },
  branch: { select: { id: true, code: true, name: true, address: true, phone: true } },
  shift: { select: { name: true } },
  customer: { select: { code: true } },
} as const;

type OrderWithRelations = Prisma.OrderGetPayload<{ include: typeof WITH_RELATIONS }>;
type OrderItemWithService = OrderWithRelations['items'][number];

/**
 * What `computeNota` decided about a request: the priced lines, the customer the
 * nota would be filed against, and every total derived from them.
 *
 * One shape for both callers on purpose. The write path persists exactly these
 * numbers; the preview path publishes exactly these numbers. If the two ever
 * needed different fields, the preview would have to compute something the
 * create does not — and that is the divergence this whole extraction exists to
 * prevent.
 */
interface ComputedNota {
  /** Null for a walk-in, and for a `becomeMember` walk-in in a preview (no row is written). */
  customerId: number | null;
  customerName: string;
  customerPhone: string | null;
  customerAddress: string | null;
  /**
   * EFFECTIVE membership for this nota: the stored flag, OR true because the
   * cashier ticked `becomeMember` — which unlocks the LOAD reward in this same
   * nota, whether or not the row has been written yet.
   */
  customerIsMember: boolean;
  lines: ResolvedLine[];
  subtotal: string;
  discount: string;
  total: string;
  paidAmount: string;
  bbAmount: string;
}

/** A line the repository resolved against the catalogue, ready to persist. */
interface ResolvedLine {
  serviceId: number;
  name: string;
  qty: string;
  unitPrice: string;
  /**
   * The NET the customer pays for this line: `grossSubtotal - discountAmount`.
   * This is what is persisted on `order_items.subtotal`, so
   * `SUM(order_items.subtotal) = orders.total` holds by construction.
   */
  subtotal: string;
  notes: string | null;
  /** tracksStock services move the shelf; coinOut > 0 moves the coin drawer. */
  tracksStock: boolean;
  coinOut: number;
  /** Service category — SELF_SERVICE/ITEM lines need no shop work. */
  category: string;
  /** The resolved-line subtotal BEFORE the promo discount (snapshot of gross). */
  grossSubtotal: string;
  /** The winning CATALOGUE promo's discount for this line; "0.00" when none matched. */
  promoDiscount: string;
  /**
   * The service's unit type (LOAD / KG / ITEM / COIN / SASET / JERIGEN). Only a
   * LOAD line can take the member reward, so the decision needs it on the line
   * rather than a second catalogue lookup at write time.
   */
  unitType: string;
  /** The member LOAD reward taken off this line; "0.00" when this line has none. */
  loadReward: string;
  /** The label printed beside the reward, or null when this line carries none. */
  discountLabel: string | null;
  /** EVERYTHING taken off this line: catalogue promo + LOAD reward. */
  discountAmount: string;
  /**
   * The line's own net price: `grossSubtotal - discountAmount`. Persisted on
   * `order_items.net_amount` and kept equal to `subtotal` by construction — it is
   * stored twice because `net_amount` is the settlement basis and must survive a
   * promo being repriced later, while `subtotal` is the printed line total.
   */
  netAmount: string;
  /**
   * The caller asked to pay for THIS line at creation. Carried on the resolved
   * line (rather than re-read from `input.items` by index) so the flag travels
   * with the price it belongs to, whatever happens to the list in between.
   */
  settle: boolean;
}

/**
 * The slice of an order line the settlement guards need. Deliberately narrow:
 * the guards reason about money and settlement state only, never about prices
 * or catalogue data.
 */
interface SettleableItem {
  id: number;
  name: string;
  /** Decimal from Prisma; converted with String() wherever it is compared. */
  netAmount: unknown;
  discountAmount: unknown;
  settledAt: Date | null;
}

/**
 * A DATE column comes back as a Date at midnight UTC; slicing the ISO string
 * gives the stored calendar date without shifting it through the process
 * timezone.
 */
function toDateString(value: Date): string {
  return value.toISOString().slice(0, 10);
}

/** `user.id` -> `user.name`, for the handful of ids a response mentions. */
type UserNames = Map<number, string>;

/**
 * Resolve display names for every user id a response needs in ONE query.
 *
 * A nota names two kinds of actor: who wrote it (`orders.created_by_id`) and who
 * took each payment (`payments.received_by_id`). Joining the user table per row
 * would turn a 20-nota page into 40+ queries, so the ids are deduped first and
 * resolved as a single `IN (...)`. A missing id stays missing: the caller falls
 * back to null, and the id itself is still on the wire.
 */
async function resolveUserNames(ids: Array<number | null>): Promise<UserNames> {
  const unique = [...new Set(ids.filter((id): id is number => typeof id === 'number'))];
  if (unique.length === 0) return new Map();

  const rows = await prisma.user.findMany({
    where: { id: { in: unique } },
    select: { id: true, name: true },
  });

  return new Map(rows.map((row) => [row.id, row.name]));
}

/** Every user id a single order row mentions — the create/payment actors. */
function userIdsOf(row: OrderWithRelations): Array<number | null> {
  return [row.createdById, ...row.payments.map((payment) => payment.receivedById)];
}

/**
 * One order line on the wire.
 *
 * The three money fields follow the order a receipt prints them:
 *
 *   `subtotal` / `grossAmount` -> `discountAmount` -> `netAmount`
 *
 * `subtotal` is the price BEFORE any discount. Note the DELIBERATE mismatch with
 * the column it is built from: `order_items.subtotal` stores the NET (that is
 * what the report queries sum as "line money"), while the wire sends the GROSS
 * under the same name the nota-level `orders.subtotal` uses. The old shape sent
 * the net here and the gross at the nota level, and a till that printed
 * `subtotal` next to `discountAmount` and subtracted them cut the promo twice —
 * the server charged 20.000, the paper said 10.000. A client must be able to
 * read the same field name at both levels and get the same kind of number.
 *
 * `netAmount` is what the customer pays for the line, and summing it over the
 * lines gives `orders.total` (a manual nota-level discount is not allocated to
 * any line, so it is the one case where the sum exceeds `total`).
 */
function toItemView(row: OrderItemWithService): OrderItemView {
  return {
    id: row.id,
    serviceId: row.serviceId,
    name: row.name,
    unitType: row.service?.unitType ?? null,
    qty: String(row.qty),
    unitPrice: String(row.unitPrice),
    subtotal: String(row.grossAmount),
    grossAmount: String(row.grossAmount),
    discountAmount: String(row.discountAmount),
    discountLabel: row.discountLabel,
    netAmount: String(row.netAmount),
    settled: row.settledAt !== null,
    settledAt: row.settledAt?.toISOString() ?? null,
    settlementLabel: row.settledAt === null ? null : `LUNAS ${jakartaStamp(row.settledAt)}`,
    sortOrder: row.sortOrder,
    notes: row.notes,
  };
}

/**
 * Order-level cash totals.
 *
 * A nota can be settled by several payments, so the printed slip needs one
 * number for "cash in" and one for "change out". Only CASH counts: a QRIS row
 * moved no physical money, so folding it in would claim the drawer holds money
 * it never received. A nota with no CASH row at all has neither figure — null,
 * not "0.00", so the client can hide the line instead of printing a zero.
 */
function cashTotalsOf(
  payments: { method: string; tenderedAmount: unknown; changeAmount: unknown }[]
): { tenderedAmount: string | null; changeAmount: string | null } {
  const cash = payments.filter((payment) => payment.method === 'CASH');
  if (cash.length === 0) return { tenderedAmount: null, changeAmount: null };

  const sumOf = (pick: (payment: { tenderedAmount: unknown; changeAmount: unknown }) => unknown) => {
    const values = cash
      .map(pick)
      .filter((value) => value !== null && value !== undefined)
      .map((value) => String(value));

    // A CASH row with no recorded tendered amount predates the column; summing
    // nothing is "unknown", not zero.
    return values.length === 0 ? null : sumMoney(values);
  };

  return {
    tenderedAmount: sumOf((payment) => payment.tenderedAmount),
    changeAmount: sumOf((payment) => payment.changeAmount),
  };
}

function toPaymentView(row: Prisma.PaymentGetPayload<object>, names: UserNames): PaymentView {
  return {
    id: row.id,
    method: row.method as PaymentMethod,
    amount: String(row.amount),
    tenderedAmount: row.tenderedAmount === null ? null : String(row.tenderedAmount),
    changeAmount: row.changeAmount === null ? null : String(row.changeAmount),
    reference: row.reference,
    shiftId: row.shiftId,
    receivedById: row.receivedById,
    receivedByName: row.receivedById === null ? null : names.get(row.receivedById) ?? null,
    paidAt: row.paidAt.toISOString(),
  };
}

function toOrderView(row: OrderWithRelations, names: UserNames): OrderView {
  const cash = cashTotalsOf(row.payments);
  const items = row.items.map(toItemView);

  return {
    id: row.id,
    branchId: row.branchId,
    branch: row.branch,
    code: row.code,
    businessDate: toDateString(row.businessDate),
    shiftId: row.shiftId,
    shiftName: row.shift.name,
    customerId: row.customerId,
    customerName: row.customerName,
    customerCode: row.customer?.code ?? null,
    customerPhone: row.customerPhone,
    customerAddress: row.customerAddress,
    garmentCount: row.garmentCount,
    pickupDate: row.pickupDate === null ? null : toDateString(row.pickupDate),
    pickupSlot: row.pickupSlot ?? null,
    // A TIME(0) column comes back as a Date anchored at 1970-01-01 UTC; only its
    // clock part is meaningful, so it is read through the shared helper instead
    // of being serialised as a timestamp.
    pickupTime: row.pickupTime === null ? null : timeColumnToHhmm(row.pickupTime),
    pickupLabel:
      row.pickupDate === null || row.pickupSlot === null
        ? null
        : pickupLabel(
            toDateString(row.pickupDate),
            row.pickupSlot as PickupSlot,
            row.pickupTime === null ? null : timeColumnToHhmm(row.pickupTime)
          ),
    status: row.status as OrderStatus,
    isFree: row.isFree,
    receivedAt: row.receivedAt.toISOString(),
    promisedAt: row.promisedAt === null ? null : row.promisedAt.toISOString(),
    finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
    pickedUpAt: row.pickedUpAt === null ? null : row.pickedUpAt.toISOString(),
    subtotal: String(row.subtotal),
    discount: String(row.discount),
    total: String(row.total),
    paidAmount: String(row.paidAmount),
    bbAmount: String(row.bbAmount),
    tenderedAmount: cash.tenderedAmount,
    changeAmount: cash.changeAmount,
    notes: row.notes,
    createdById: row.createdById,
    cashierName: row.createdById === null ? null : names.get(row.createdById) ?? null,
    items,
    payments: row.payments.map((payment) => toPaymentView(payment, names)),
    settlement: settlementOf(items),
  };
}

/**
 * Split the lines into paid and open, with the money on each side.
 *
 * Computed from the lines rather than from `orders.paid_amount` on purpose: the
 * till collecting the balance needs the ids of the OPEN lines, and a figure it
 * can hand straight to the payments route without re-adding anything itself.
 */
function settlementOf(items: OrderItemView[]): OrderView['settlement'] {
  const open = items.filter((item) => !item.settled);
  const settled = items.filter((item) => item.settled);

  return {
    settledAmount: sumMoney(settled.map((item) => item.netAmount)),
    openAmount: sumMoney(open.map((item) => item.netAmount)),
    openItemIds: open.map((item) => item.id),
    settledLines: settled.length,
    openLines: open.length,
  };
}

/** True when the failure is the daily receipt sequence colliding with a peer. */
function isSequenceCollision(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return false;
  }

  const target = String((error.meta as { target?: unknown } | undefined)?.target ?? '');
  return target.includes('daily_seq') || target.includes('orders_branch_id_code_key');
}

/** `IST-YYYYMMDD-NNN`, numbered per branch per business day. */
function buildOrderCode(businessDate: string, dailySeq: number): string {
  const compact = businessDate.replace(/-/g, '');
  return `IST-${compact}-${String(dailySeq).padStart(3, '0')}`;
}

/**
 * What the customer physically handed over. CASH defaults to the amount applied
 * (exactly enough, no change); QRIS hands over no cash at all, so both columns
 * stay null and the drawer arithmetic never sees a transfer.
 */
function tenderedAmountOf(method: PaymentMethod, amount: string, tendered?: string): string | null {
  if (method !== 'CASH') return null;
  return tendered ?? amount;
}

function changeAmountOf(method: PaymentMethod, amount: string, tendered?: string): string | null {
  if (method !== 'CASH') return null;
  return subtractMoney(tendered ?? amount, amount);
}

export class PrismaOrderRepository implements OrderRepository {
  async list(params: PaginationParams, scope: Record<string, unknown>): Promise<OrderListResult> {
    const where: Prisma.OrderWhereInput = {};

    // Session-derived tenant selector, mapped onto this table's own column.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const filters = params.filters ?? {};

    const status = String(filters.status ?? '').toUpperCase();
    if (['RECEIVED', 'PROCESSING', 'DONE', 'PICKED_UP', 'CANCELLED'].includes(status)) {
      where.status = status as OrderStatus;
    }

    const customerId = Number(filters.customerId);
    if (Number.isInteger(customerId) && customerId > 0) where.customerId = customerId;

    // ── money state, NOT the wash state ──────────────────────────────────────
    // `bbAmount` is the persisted piutang (what is still owed) and is the same
    // column the dashboard sums as `receivable` and /api/receivables filters on.
    // Deliberately NOT derived from `order_items.settled_at`: notas written
    // before per-item settlement existed have their lines open while bb_amount
    // is 0 (fully paid), so an item-based filter would resurrect 43 already-paid
    // notas as "pending".
    //
    // A CANCELLED nota lands in neither bucket — the wash was voided, so there is
    // nothing to collect and nothing was paid. `?status=CANCELLED` still lists
    // them, which is why this clause is skipped when the caller asked for
    // CANCELLED explicitly.
    const payment = String(filters.payment ?? '').toLowerCase();
    const statusAskedFor = String(filters.status ?? '').toUpperCase();
    if (payment === 'pending' || payment === 'paid') {
      where.bbAmount = payment === 'pending' ? { gt: 0 } : { lte: 0 };
      if (statusAskedFor !== 'CANCELLED') where.status = { not: 'CANCELLED' };
    }

    const from = filters.from;
    const to = filters.to;
    if (typeof from === 'string' || typeof to === 'string') {
      const range: Prisma.DateTimeFilter = {};
      if (typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        range.gte = new Date(`${from}T00:00:00.000Z`);
      }
      if (typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
        // Inclusive end date: the whole day, not midnight of it.
        range.lt = new Date(`${to}T00:00:00.000Z`);
        range.lt.setUTCDate(range.lt.getUTCDate() + 1);
      }
      where.receivedAt = range;
    }

    const search = params.search?.trim();
    if (search) {
      where.OR = [
        { code: { contains: search } },
        { customerName: { contains: search } },
      ];
    }

    const [rows, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: WITH_RELATIONS,
        orderBy: [{ receivedAt: 'desc' }, { id: 'desc' }],
        skip: params.skip,
        take: params.take,
      }),
      prisma.order.count({ where }),
    ]);

    const names = await resolveUserNames(rows.flatMap(userIdsOf));
    return { items: rows.map((row) => toOrderView(row, names)), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<OrderView | null> {
    const where: Prisma.OrderWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.order.findFirst({ where, include: WITH_RELATIONS });
    if (!row) return null;

    return toOrderView(row, await resolveUserNames(userIdsOf(row)));
  }

  async listReceivables(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<OrderListResult> {
    const where: Prisma.OrderWhereInput = { bbAmount: { gt: 0 } };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    // A cancelled nota is not a receivable: nothing will ever be collected on it.
    where.status = { not: 'CANCELLED' };

    const search = params.search?.trim();
    if (search) {
      where.OR = [{ code: { contains: search } }, { customerName: { contains: search } }];
    }

    const [rows, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: WITH_RELATIONS,
        orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
        skip: params.skip,
        take: params.take,
      }),
      prisma.order.count({ where }),
    ]);

    const names = await resolveUserNames(rows.flatMap(userIdsOf));
    return { items: rows.map((row) => toOrderView(row, names)), total };
  }

  async findReceiptScoped(
    id: number,
    scope: Record<string, unknown>
  ): Promise<ReceiptView | null> {
    const where: Prisma.OrderWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.order.findFirst({
      where,
      include: WITH_RELATIONS,
    });

    if (!row) return null;

    const order = toOrderView(row, await resolveUserNames(userIdsOf(row)));
    const remaining = subtractMoney(order.total, order.paidAmount);

    return {
      branch: row.branch,
      // Rebuilt from the nota's own snapshot rather than re-reading the customer
      // row: a walk-in has no customer at all, and a renamed member must not
      // retroactively change what an already-printed slip says. The address is
      // part of that same frozen snapshot.
      customer:
        row.customerId === null
          ? null
          : {
              id: row.customerId,
              code: order.customerCode ?? '',
              name: order.customerName,
              phone: order.customerPhone,
              address: order.customerAddress,
            },
      order,
      balance: {
        // Normalised to two decimals: a receipt prints money in one shape, and
        // mixing "19500" with "0.00" on the same slip looks like a bug.
        total: fromCents(toCents(order.total)),
        paid: fromCents(toCents(order.paidAmount)),
        remaining,
        fullyPaid: compareMoney(remaining, '0') === 0,
      },
      printedAt: new Date().toISOString(),
    };
  }

  /**
   * Allocate the daily sequence and write the nota.
   *
   * A unique-index collision on `(branch_id, business_date, daily_seq)` means a
   * second device read the same MAX() a millisecond earlier. The whole write is
   * retried with a fresh read, which is cheaper and simpler than a counter table
   * and cannot hand out a duplicate number.
   */
  async create(input: CreateOrderInput): Promise<OrderView> {
    const MAX_ATTEMPTS = 3;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.createOnce(input);
      } catch (error) {
        if (attempt < MAX_ATTEMPTS && isSequenceCollision(error)) continue;
        throw error;
      }
    }

    throw new ConflictError(
      'Could not allocate the next nota number for today: another device kept taking it. Try again.'
    );
  }

  private async createOnce(input: CreateOrderInput): Promise<OrderView> {
    const dateOnly = new Date(`${input.businessDate}T00:00:00.000Z`);

    return prisma.$transaction(async (tx) => {
      // EVERYTHING that turns the request into priced, validated numbers lives in
      // `computeNota`, shared verbatim with the read-only preview. This half only
      // WRITES what that computation decided, which is what makes a preview
      // trustworthy: the till cannot be quoted a total the create will not charge.
      const nota = await this.computeNota(tx, input, { write: true, assumeMember: false });
      const { lines, subtotal, discount, total, paidAmount, bbAmount } = nota;
      const { customerId, customerName, customerPhone, customerAddress } = nota;

      const last = await tx.order.findFirst({
        where: { branchId: input.branchId, businessDate: dateOnly },
        orderBy: { dailySeq: 'desc' },
        select: { dailySeq: true },
      });

      const dailySeq = (last?.dailySeq ?? 0) + 1;
      const code = buildOrderCode(input.businessDate, dailySeq);

      // Instant-DONE rule (hanz): a nota whose lines contain NO shop work
      // (no FULL_SERVICE and no EXPRESS line — SELF_SERVICE is washed by the
      // customer and ITEM lines are accessories) skips the production queue
      // entirely: it is written DONE with finishedAt stamped at the same
      // instant as creation. A mixed nota (any FULL_SERVICE/EXPRESS line)
      // keeps the normal RECEIVED chain. useFree overrides everything (the
      // free nota is born PICKED_UP). Kasir later PATCHes PICKED_UP when the
      // customer walks out — DONE -> PICKED_UP is already a legal transition.
      const instantDone =
        !input.useFree && lines.every((line) => line.category !== 'FULL_SERVICE' && line.category !== 'EXPRESS');
      const now = new Date();

      const order = await tx.order.create({
        data: {
          branchId: input.branchId,
          code,
          dailySeq,
          businessDate: dateOnly,
          shiftId: input.shiftId,
          customerId,
          customerName,
          customerPhone,
          customerAddress,
          garmentCount: input.garmentCount ?? 0,
          // The pickup promise, printed on the nota. All null together when no
          // schedule was agreed — the pair is enforced by the payload schema,
          // and the hour is only ever set alongside date + slot.
          pickupDate: input.pickupDate,
          pickupSlot: input.pickupSlot,
          pickupTime: input.pickupTime,
          status: input.useFree ? 'PICKED_UP' : instantDone ? 'DONE' : 'RECEIVED',
          // A free nota is settled the moment it is written: total 0, paid 0,
          // bb 0 — LUNAS by construction, and PICKED_UP so it never shows up
          // as work waiting in the production queue.
          pickedUpAt: input.useFree ? now : null,
          // Pure self-service work is finished the moment it is written —
          // the customer washes it themselves; the shop has nothing to do.
          finishedAt: input.useFree ? null : instantDone ? now : null,
          promisedAt: input.promisedAt,
          subtotal,
          discount,
          total,
          paidAmount,
          bbAmount,
          isFree: input.useFree,
          notes: input.notes,
          createdById: input.createdById,
          items: {
            create: lines.map((line, lineIndex) => ({
              branchId: input.branchId,
              serviceId: line.serviceId,
              name: line.name,
              qty: line.qty,
              unitPrice: line.unitPrice,
              // `subtotal` is the NET the customer pays for this line and
              // `grossAmount` the price before any discount, so
              // SUM(order_items.subtotal) = orders.total stays true and the
              // receipt can still show what the line cost before the cut.
              subtotal: line.subtotal,
              grossAmount: line.grossSubtotal,
              discountAmount: line.discountAmount,
              discountLabel: line.discountLabel,
              // The settlement basis, stored so a promo repriced later cannot
              // rewrite what this line was worth when it was paid for.
              netAmount: line.netAmount,
              // Stamped only for a line the caller paid for in this request. A
              // free nota's lines stay NULL: there is no payment behind them, so
              // there is nothing to allocate.
              settledAt: line.settle ? now : null,
              // Position on the printed nota = position in the request array.
              // Frozen here so a reprint lists the lines the way the cashier
              // entered them, instead of inheriting whatever order the storage
              // engine happens to hand back.
              sortOrder: lineIndex,
              notes: line.notes,
            })),
          },
        },
      });

      await this.deductAccessoryStock(tx, input, lines, code);
      await this.recordCoinSale(tx, input, lines, order.id, code);

      // The payment rows are created in the order the caller sent them, and the
      // ids are kept alongside the money each one still has to give away. The
      // allocation walk below spends that remainder greedily.
      const createdPayments: { id: number; remainingCents: number }[] = [];

      for (const payment of input.payments) {
        const row = await tx.payment.create({
          data: {
            branchId: input.branchId,
            orderId: order.id,
            shiftId: input.shiftId,
            method: payment.method,
            amount: payment.amount,
            // CASH always records what was handed over: an omitted value means
            // "exactly the amount", which keeps the drawer arithmetic and the
            // database CHECK honest instead of leaving the column null.
            tenderedAmount: tenderedAmountOf(payment.method, payment.amount, payment.tenderedAmount),
            changeAmount: changeAmountOf(payment.method, payment.amount, payment.tenderedAmount),
            reference: payment.reference ?? null,
            receivedById: input.createdById,
          },
          select: { id: true },
        });

        createdPayments.push({ id: row.id, remainingCents: toCents(payment.amount) });
      }

      // ── Attribute the money to the lines it bought ──────────────────────
      // A line flagged `settle: true` was stamped `settled_at` above, but a
      // stamp on its own leaves the audit trail broken: nothing on the nota
      // says WHICH payment bought that line, so a later reversal or report has
      // to guess. `payment_allocations` is that link, and it has to be written
      // in the SAME transaction as the nota — otherwise there is a window where
      // a settled line has no money behind it.
      //
      // The attribution is deterministic: the settled lines are walked in the
      // order they appear on the nota, and each one takes the EARLIEST payment
      // that still has unallocated money covering its net amount. The exact-sum
      // guard above already proved `sum(settled lines' net) === sum(payments)`,
      // so this greedy walk always covers every line and never overdraws a
      // payment.
      //
      // A settled line whose net amount is 0.00 (fully discounted by a promo or
      // the LOAD reward) gets NO row: `payment_allocations.amount` has a
      // `> 0` CHECK, and there is no money to point at. `applyPayment` applies
      // the same rule to a zero-net open line when it closes a balance.
      const settledAtCreation = lines.filter((line) => line.settle);

      if (settledAtCreation.length > 0) {
        // Nested creates insert one row per line, in array order, inside this
        // transaction — so the ascending ids line up with `lines` index for
        // index. Reading them back is cheaper and safer than trusting the
        // returned shape of a nested write to preserve order.
        const itemRows = await tx.orderItem.findMany({
          where: { orderId: order.id },
          orderBy: { id: 'asc' },
          select: { id: true },
        });

        let paymentIndex = 0;

        for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
          const line = lines[lineIndex];
          if (!line.settle) continue;

          const lineCents = toCents(line.netAmount);
          if (lineCents <= 0) continue;

          while (
            paymentIndex < createdPayments.length &&
            createdPayments[paymentIndex].remainingCents < lineCents
          ) {
            paymentIndex += 1;
          }

          const payer = createdPayments[paymentIndex];
          // Unreachable once the exact-sum guard passed; bailing out is still
          // better than writing an allocation against money that is not there.
          if (!payer) break;

          await tx.paymentAllocation.create({
            data: {
              paymentId: payer.id,
              orderItemId: itemRows[lineIndex].id,
              amount: line.netAmount,
            },
          });

          payer.remainingCents -= lineCents;
        }
      }

      const stored = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: WITH_RELATIONS,
      });

      return toOrderView(stored, await resolveUserNames(userIdsOf(stored)));
    });
  }

  /**
   * Turn a `CreateOrderInput` into priced, validated numbers: the ONE money path
   * shared by `create` and `preview`.
   *
   * WHY IT IS ITS OWN METHOD: the till has to show the customer the amount it is
   * about to charge, INCLUDING the member LOAD reward, before any cash moves.
   * That reward is decided from the ledger (how many loads this customer has paid
   * for, how many rewards they have already spent) and lands on one line the
   * server picks, so no client can reproduce it. Writing a second pricing routine
   * for the preview would be worse than the bug it fixes: the two numbers would
   * drift, and a preview that is merely CLOSE is a preview that lies exactly when
   * the difference matters. So the preview calls THIS with `write: false`, and the
   * two can only disagree if this method disagrees with itself.
   *
   * `write: false` is a hard promise: no customer row is created or promoted, no
   * order, no order item, no payment, no allocation, no stock movement, no coin
   * movement, and no daily sequence read (that lives in `createOnce`, after this
   * returns, precisely so a preview cannot burn a receipt number). What still runs
   * is every RULE — the service exists, is active, belongs to this branch, the qty
   * is whole where the unit demands it, the declared price matches the effective
   * one, the discount fits the subtotal, and the LOAD reward is planned and
   * applied. A cart that would be refused must be refused here too, otherwise the
   * till quotes a nota that the create will reject.
   *
   * The two PAYMENT-dependent guards (overpay, and "a settle:true line needs
   * money") run only when the request actually carries payments. At cart time the
   * cashier has not typed the cash yet: refusing a preview over money that does
   * not exist yet would make the route unusable at the exact moment it is needed.
   * When payments ARE sent they are checked identically, so the till learns about
   * an overpay BEFORE the customer hands anything over — which is the whole point
   * of previewing a nota the cashier already filled in.
   *
   * `assumeMember` answers the one question the stored flag cannot: the cashier
   * ticked "daftar sebagai member" for an EXISTING customer. The create promotes
   * that row and the reward applies within the same nota, so a preview that read
   * only `customers.is_member` would quote a price the create never charges.
   */
  private async computeNota(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput,
    options: { write: boolean; assumeMember: boolean }
  ): Promise<ComputedNota> {
    // The covering shift template was resolved by the usecase (input.shiftId);
    // the repository writes it verbatim.
    let customerName = input.customerName;
    // A phone typed at the counter wins; otherwise a registered customer
    // supplies its own number. Both are a SNAPSHOT: a later edit to the
    // customer row must never rewrite what this nota recorded.
    let customerPhone = input.customerPhone;
    // The address follows the same rule: what the cashier typed wins, otherwise
    // the registered customer supplies its own — and it is a SNAPSHOT.
    let customerAddress = input.customerAddress;

    // ── Wave 11: the membership checkbox ────────────────────────────────
    // Walk-in + becomeMember: a member row is created HERE, in the same
    // transaction as the nota, and the nota is linked to it — there is no
    // window where the member exists without its first nota. The code comes
    // from the shared allocator in `customerCode.ts`, the same one the
    // customer register uses, so the two minting flows cannot disagree. It is
    // not a reservation: two devices may read the same MAX, hence the retry.
    let customerId = input.customerId;
    // EFFECTIVE membership for this nota, not merely the stored column: see
    // `assumeMember` above.
    let customerIsMember = false;

    if (input.becomeMember && customerId === null) {
      // A PREVIEW writes no member row: it has no id to link, and a cart the
      // cashier abandons must not leave a customer behind. `becomesMember` in
      // the response is what tells the till the row is still to come.
      //
      // This cannot move the price either way. A brand-new member has no LOAD
      // history, so `loadPromoCounters` would count 0 loads and 0 rewards spent
      // for it — the counters `applyLoadReward` uses when there is no customer id
      // at all. That is why the preview does not have to invent a customer row to
      // stay exact.
      if (options.write) {
        // A nota always carries a name (the usecase refuses one without it),
        // and the phone is already normalised by the validation layer.
        if (!customerName) {
          throw new ValidationError('Registering a walk-in as a member needs a customer name.');
        }

        for (let memberAttempt = 0; memberAttempt < CUSTOMER_CODE_ATTEMPTS; memberAttempt += 1) {
          const code = await nextCustomerCode(tx, input.branchId);

          try {
            const member = await tx.customer.create({
              data: {
                branchId: input.branchId,
                code,
                name: customerName,
                phone: customerPhone,
                status: 'ACTIVE',
                isMember: true,
              },
              select: { id: true },
            });
            customerId = member.id;
            break;
          } catch (error) {
            // Another device minted the same CUST code between our read and
            // the write — re-read the MAX and try the next number.
            const isDuplicate =
              error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
            if (!isDuplicate || memberAttempt === CUSTOMER_CODE_ATTEMPTS - 1) {
              if (isDuplicate) {
                throw new ConflictError(
                  'Could not allocate the next member code: another device kept taking it. Try again.'
                );
              }
              throw error;
            }
          }
        }
      }

      customerIsMember = true;
    }

    if (customerId !== null) {
      const customer = await tx.customer.findFirst({
        where: { id: customerId, branchId: input.branchId },
        select: { id: true, name: true, phone: true, address: true, isMember: true },
      });

      if (!customer) throw new NotFoundError('Customer');
      customerName = customerName ?? customer.name;
      customerPhone = customerPhone ?? customer.phone;
      customerAddress = customerAddress ?? customer.address;
      customerIsMember = customer.isMember;

      // becomeMember + an EXISTING customer: promote the row, in the same
      // transaction as the nota that promoted it. A preview must NOT promote —
      // the cart may still be abandoned — but it must price the nota the create
      // WOULD write, so it reports the effective membership instead.
      if (input.becomeMember) {
        if (options.write) {
          await tx.customer.update({
            where: { id: customer.id },
            data: { isMember: true },
            select: { id: true },
          });
        }
        customerIsMember = true;
      }
    }

    if (!customerName) {
      throw new ValidationError('Every nota carries a customer name.');
    }

    // ── Wave 7: the loyalty free path ────────────────────────────────────
    // The slot balance is computed INSIDE this transaction (same rule as the
    // stock availability read below: a count checked outside the write it
    // protects is not a check). The customer row is locked FOR UPDATE so two
    // kasir devices cannot redeem the same last slot.
    let lines: ResolvedLine[];
    let subtotal: string;
    let discount: string;
    let total: string;
    let paidAmount: string;
    let bbAmount: string;

    if (input.useFree) {
      if (customerId === null) {
        throw new ValidationError(
          'A loyalty free nota must point at a registered customer (customerId). ' +
            'There is no slot to redeem without a customer.'
        );
      }
      if (input.payments.length > 0) {
        throw new ValidationError(
          'A loyalty free nota carries no money: total = 0 and it is LUNAS at creation. ' +
            'Remove the payments array.'
        );
      }
      // Per-item settlement has nothing to settle on a free nota: every line is
      // already 0.00, so a `settle` flag would only be a way to send money the
      // nota does not owe.
      if (input.items.some((item) => item.settle === true)) {
        throw new ValidationError(
          'A loyalty free nota is settled by construction: every line is 0.00 and it carries no ' +
            'money. Remove the settle flag from its items.'
        );
      }

      // Harmless in a preview: a transaction that writes nothing releases the
      // row the moment it commits, so the lock costs one statement and blocks
      // nobody.
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} FOR UPDATE`;

      const settings = await tx.loyaltySettings.findUnique({ where: { id: 1 } });
      const freeEvery = settings?.freeEvery ?? 10;
      const counters = await loyaltyCounters(tx, customerId, input.branchId);
      const slots = Math.max(0, Math.floor(counters.qualifiedCount / freeEvery) - counters.freeUsedCount);

      if (slots <= 0) {
        throw new ValidationError('No free slot available for this customer.');
      }

      // Zero prices: the nota is free, so no catalogue/promo resolution runs
      // at all — a promo must never "discount" a nota that already costs
      // nothing. Stock and coins still move (the items physically leave).
      lines = await this.resolveFreeLines(tx, input);
      subtotal = '0.00';
      discount = '0.00';
      total = '0.00';
      paidAmount = '0.00';
      bbAmount = '0.00';
    } else {
      // ── The paid path ─────────────────────────────────────────────────
      lines = await this.resolveLines(tx, input);

      // ── Wave 13 Phase 2: the member LOAD reward ───────────────────────
      // Computed and written INSIDE this transaction, after the lines are
      // priced and before any total is summed, so the reward is part of the
      // nota it discounts rather than a second write that can disagree.
      await this.applyLoadReward(tx, input, customerId, lines, options.assumeMember);

      // The nota's subtotal is the GROSS sum. The promos are NOT taken off it
      // here — they live in `discount`, once. Summing the POST-promo line
      // subtotals instead subtracted every promo twice and under-billed the
      // customer by exactly the promo amount (8.000-800 + 12.000-1.000 +
      // 7.000 wrote 25.200 / 1.800 / 23.400 when the customer owed 25.200).
      //
      // Invariant kept: SUM(order_items.subtotal) = orders.total whenever the
      // nota carries no manual nota-level discount, because each line's
      // subtotal is its net (gross - its own discounts) and
      // total = gross sum - every line's discount. A manual discount is NOT
      // allocated to a line, so with one present the line sum exceeds total by
      // exactly that amount.
      subtotal = sumMoney(lines.map((line) => line.grossSubtotal));

      const promoTotal = sumMoney(lines.map((line) => line.discountAmount));
      discount = sumMoney([input.discount, promoTotal]);

      if (compareMoney(discount, subtotal) > 0) {
        throw new ValidationError(
          `The discount (${discount}) cannot exceed the subtotal (${subtotal}).`
        );
      }

      total = subtractMoney(subtotal, discount);

      const paidCents = input.payments.reduce((sum, payment) => {
        const cents = toCents(payment.amount);
        if (cents <= 0) {
          throw new ValidationError('Every payment must be greater than zero.');
        }
        return sum + cents;
      }, 0);

      // Payment-dependent: see the docblock. With no payments this is 0 against
      // a non-negative total, so skipping it changes nothing the till can see —
      // but the guard stays exactly where it was for a body that DOES carry cash.
      if (input.payments.length > 0 && paidCents > toCents(total)) {
        throw new ValidationError(
          `The payments add up to ${fromCents(paidCents)} but the nota totals ${total}. ` +
            'Only the nota total is applied — send the extra cash as tenderedAmount so the change ' +
            'comes back to the customer.'
        );
      }

      paidAmount = fromCents(paidCents);
      bbAmount = fromCents(toCents(total) - paidCents);

      // ── Per-item settlement at creation ────────────────────────────────
      // A line flagged `settle: true` is bought by THIS request, so the money
      // sent has to be exactly the sum of those lines' net amounts. One rupiah
      // off is refused instead of rounded: the allocation that will be written
      // records what the line cost, and a tolerance is how the two end up
      // disagreeing later.
      //
      // Both halves of this rule are payment-dependent. A preview with no
      // payments is a cart the cashier is still building — the tick is an
      // intention, not a payment — so it must not be refused; the create that
      // follows the cash being typed still refuses it.
      const settledLines = lines.filter((line) => line.settle);

      if (settledLines.length > 0 && input.payments.length > 0) {
        const settledSum = sumMoney(settledLines.map((line) => line.netAmount));

        if (compareMoney(settledSum, paidAmount) !== 0) {
          throw new ValidationError(
            `The lines flagged settle: true add up to ${settledSum} but the payments add up to ` +
              `${paidAmount}. A settled line is paid in full, so the two figures must match exactly.`
          );
        }
      } else if (settledLines.length > 0 && options.write) {
        throw new ValidationError(
          'A line flagged settle: true must be paid for: send the payment that covers it, or ' +
            'drop the flag and let it be paid at pickup.'
        );
      }
    }

    return {
      customerId,
      customerName,
      customerPhone,
      customerAddress,
      customerIsMember,
      lines,
      subtotal,
      discount,
      total,
      paidAmount,
      bbAmount,
    };
  }

  /**
   * Price a cart exactly as `create` would, and write nothing.
   *
   * The body is the create body, verbatim — the router validates it with the same
   * schema — so the till has one payload to build, not two that can drift apart.
   * Everything money-related comes from `computeNota`; this method only adds the
   * display context the till needs (shop header, shift name, customer identity)
   * and the two warnings a cashier can act on.
   *
   * This is NOT a reservation. The reward counters are re-derived and the
   * customer row locked inside the create transaction, so another till can spend
   * the same reward between a preview and a create. A 400 on the create therefore
   * means "preview again", never "retry the same body".
   */
  async preview(input: CreateOrderInput): Promise<NotaPreviewView> {
    return prisma.$transaction(async (tx) => {
      // A transaction that writes nothing, on purpose: every read below then sees
      // ONE snapshot of the catalogue, the counters and the settings, instead of
      // several reads that could straddle another till's nota.
      const nota = await this.computeNota(tx, input, {
        write: false,
        assumeMember: input.becomeMember === true,
      });

      const branch = await tx.branch.findUnique({
        where: { id: input.branchId },
        select: { id: true, code: true, name: true, address: true, phone: true },
      });

      const shift = await tx.shiftTemplate.findUnique({
        where: { id: input.shiftId },
        select: { name: true },
      });

      const customer =
        nota.customerId === null
          ? null
          : await tx.customer.findFirst({
              where: { id: nota.customerId, branchId: input.branchId },
              select: { id: true, code: true },
            });

      // Same field names as a nota line, so one renderer draws both — including
      // the meaning of `subtotal`, which is the GROSS here exactly as it is on
      // the nota and at the nota level. Sending the net under that name is what
      // let a till subtract the promo a second time.
      const items: NotaPreviewLine[] = nota.lines.map((line, index) => ({
        serviceId: line.serviceId,
        name: line.name,
        unitType: line.unitType,
        qty: line.qty,
        unitPrice: line.unitPrice,
        subtotal: line.grossSubtotal,
        grossAmount: line.grossSubtotal,
        discountAmount: line.discountAmount,
        discountLabel: line.discountLabel,
        netAmount: line.netAmount,
        sortOrder: index,
        notes: line.notes,
        settle: line.settle,
      }));

      // SUM(qty) over the LOAD lines in the cart. Integer thousandths, because
      // qty is a decimal string and 0.1 + 0.2 in floating point is how a cart
      // starts disagreeing with itself. LOAD lines are whole units anyway.
      const loadsInCart =
        nota.lines
          .filter((line) => line.unitType === 'LOAD')
          .reduce((sum, line) => sum + toThousandths(line.qty), 0) / 1000;

      const settings = await tx.loadPromoSettings.findUnique({ where: { id: 1 } });

      let loadPromo: NotaPreviewView['loadPromo'] = null;

      // Null in exactly the cases the create writes no reward: promo off, the
      // singleton missing, or no customer to accrue for. Reporting a block of
      // zeroes instead would read like "the promo is on and this cart earned
      // nothing", which is a different (and wrong) story.
      if (settings && settings.isActive && nota.customerId !== null) {
        const { totalLoads, rewardsUsed } = await loadPromoCounters(
          tx,
          nota.customerId,
          input.branchId
        );
        const rewardsAvailable = rewardsAvailableOf(
          totalLoads,
          rewardsUsed,
          settings.paidLoadsBefore
        );

        // `applied` is whatever actually landed on the lines — read back off them
        // rather than recomputed, so the figure can never disagree with the
        // per-line discounts beside it.
        const applied = sumMoney(nota.lines.map((line) => line.loadReward));
        const rewardedLine = nota.lines.find((line) => line.discountLabel !== null);

        loadPromo = {
          isActive: true,
          paidLoadsBefore: settings.paidLoadsBefore,
          rewardAmount: settings.rewardAmount.toFixed(2),
          totalLoads,
          rewardsUsed,
          rewardsAvailable,
          applied,
          discountLabel: rewardedLine?.discountLabel ?? null,
          loadsInCart,
        };
      }

      const warnings: string[] = [];

      // A reward the customer owns but this cart cannot spend. The cashier can
      // still fix it by adding a LOAD line, so it is worth saying out loud
      // instead of letting the customer discover it at the next visit.
      if (loadPromo && loadPromo.rewardsAvailable > 0 && loadsInCart === 0) {
        warnings.push(
          `This member has ${loadPromo.rewardsAvailable} reward(s) available but the cart has no ` +
            'LOAD line, so nothing is applied.'
        );
      }

      // The last reward is being spent right now. Worth flagging because it is
      // the kind of thing a cashier promises to the NEXT customer by mistake.
      if (loadPromo && loadPromo.rewardsAvailable === 1 && compareMoney(loadPromo.applied, '0.00') > 0) {
        warnings.push("This nota uses the member's last available reward.");
      }

      return {
        branch: branch ?? null,
        shiftId: input.shiftId,
        shiftName: shift?.name ?? '',
        businessDate: input.businessDate,
        customer: {
          id: nota.customerId,
          name: nota.customerName,
          code: customer?.code ?? null,
          phone: nota.customerPhone,
          // Part of the same frozen snapshot the created nota would carry.
          address: nota.customerAddress,
          isMember: nota.customerIsMember,
          becomesMember: input.becomeMember === true,
        },
        items,
        subtotal: nota.subtotal,
        discount: nota.discount,
        total: nota.total,
        paidAmount: nota.paidAmount,
        bbAmount: nota.bbAmount,
        loadPromo,
        warnings,
      };
    });
  }

  /**
   * Apply the member LOAD reward to the MOST EXPENSIVE LOAD line of this nota.
   *
   * Everything here is read inside the caller's transaction, because the
   * balance this spends is DERIVED from the ledger: `loadPromoCounters` counts
   * the loads already served and the rewards already marked. Reading it outside
   * the write it protects would let two tills spend the same last reward, so the
   * customer row is locked FOR UPDATE (the same serialisation the loyalty free
   * path uses) before the counters are read.
   *
   * The gates, in order — each one is a reason to write nothing at all:
   *
   *   1. the settings singleton exists and `is_active` is true. A MISSING row
   *      skips silently: a half-applied migration must never block a sale, and
   *      the read side is where a missing singleton is worth shouting about;
   *   2. the nota points at a customer (`customer_id` is not null) and that
   *      customer is a MEMBER — or the cashier ticked `becomeMember`, which the
   *      create promotes before it gets here and a preview must price as if it
   *      had. A walk-in accrues nothing and earns nothing;
   *   3. a reward is actually available (`rewardsAvailableOf` > 0);
   *   4. at least one LOAD line still owes something after its own promo.
   *
   * The reward is a fixed nominal, capped at what the chosen line owes. The
   * residue is FORFEITED — it is never spread over the sibling lines, and a
   * second LOAD line in the same nota stays at full price (it still counts
   * toward the next reward, because the counter counts loads served).
   */
  private async applyLoadReward(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput,
    customerId: number | null,
    lines: ResolvedLine[],
    assumeMember: boolean
  ): Promise<void> {
    // No customer and no membership tick: a walk-in accrues nothing and earns
    // nothing, so there is no counter to read and no reward to place.
    if (customerId === null && !assumeMember) return;

    const settings = await tx.loadPromoSettings.findUnique({ where: { id: 1 } });
    if (!settings || !settings.isActive) return;

    let totalLoads: number;
    let rewardsUsed: number;

    if (customerId === null) {
      // A `becomeMember` walk-in in a PREVIEW: the create mints the member row
      // first, so by the time the create reaches this point it has a real
      // customer whose counters are 0 loads / 0 rewards spent — a brand-new row
      // owns no history. Counting the same zeros here keeps the two paths exact
      // WITHOUT inventing a customer row the cashier may never commit. It also
      // matters when `paidLoadsBefore` is 0, where a zero-load ledger already
      // earns a reward: the create would grant it, so the preview must too.
      totalLoads = 0;
      rewardsUsed = 0;
    } else {
      const customer = await tx.customer.findFirst({
        where: { id: customerId, branchId: input.branchId },
        select: { id: true, isMember: true },
      });

      // `assumeMember` covers the cashier ticking "daftar sebagai member" for an
      // EXISTING customer: the create promotes that row inside this transaction
      // and the reward applies in the SAME nota, so a preview that trusted only
      // the stored flag would quote a price the create never charges. The flag is
      // never persisted here — promotion is the create's job, not the preview's.
      if (!customer || (!customer.isMember && !assumeMember)) return;

      // Serialise the two-tills race on this customer's balance. Cheap, and only
      // taken when the promo is actually on — the shipped default (is_active = 0)
      // returns above without touching a lock.
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} FOR UPDATE`;

      ({ totalLoads, rewardsUsed } = await loadPromoCounters(tx, customerId, input.branchId));
    }

    const available = rewardsAvailableOf(totalLoads, rewardsUsed, settings.paidLoadsBefore);
    if (available <= 0) return;

    const plan = planLoadReward(lines, settings.rewardAmount.toFixed(2));
    if (plan === null) return;

    const line = lines[plan.index];

    // The ordinal is the position of the load being made free, counted BEFORE
    // this nota is written: with B = 5 and 5 loads already served, this is
    // "POTONGAN LOAD KE-6". It is a label, not a number any logic reads back.
    line.loadReward = plan.applied;
    line.discountLabel = `POTONGAN LOAD KE-${totalLoads + 1}`;
    // Keep the catalogue promo and the reward as separate numbers on the line,
    // so a receipt can print both and `discount_amount` stays the total.
    line.discountAmount = sumMoney([line.promoDiscount, line.loadReward]);
    line.subtotal = subtractMoney(line.grossSubtotal, line.discountAmount);
    // The settlement basis follows the price: `net_amount` is what a payment has
    // to name to buy this line, so it is recomputed here rather than left at the
    // pre-reward value the resolver wrote.
    line.netAmount = line.subtotal;
  }

  /**
   * Resolve the lines of a FREE nota (Wave 7).
   *
   * Every price is ZERO and no promo resolution runs: the nota costs nothing
   * by definition, so there is no effective price to look up and nothing for
   * a promo to discount. What IS still resolved: the service exists, is
   * ACTIVE, the quantity shape matches the unit (a free nota of 0.5 bars of
   * soap is still a typo), and the stock/coin side-effects stay attached so
   * the items physically leave the branch exactly like a paid sale.
   */
  private async resolveFreeLines(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput
  ): Promise<ResolvedLine[]> {
    const serviceIds = [...new Set(input.items.map((item) => item.serviceId))];

    const services = await tx.service.findMany({
      where: { id: { in: serviceIds } },
      select: {
        id: true,
        name: true,
        unitType: true,
        category: true,
        isActive: true,
        archivedAt: true,
        tracksStock: true,
        coinOut: true,
        branchId: true,
      },
    });

    const serviceById = new Map(services.map((service) => [service.id, service]));

    // The branch's availability flags for exactly these services. A free nota
    // charges nothing, but it still moves goods, so a service this outlet
    // switched off must not leave the shelf through it.
    const disabledRows = await tx.branchServicePrice.findMany({
      where: { branchId: input.branchId, serviceId: { in: serviceIds }, isActive: false },
      select: { serviceId: true },
    });
    const disabledByBranch = new Set(disabledRows.map((row) => row.serviceId));

    const lines: ResolvedLine[] = [];

    for (const item of input.items) {
      const service = serviceById.get(item.serviceId);
      if (!service) {
        throw new ValidationError(
          `Service ${item.serviceId} does not exist. Refresh the price list.`
        );
      }
      // Archived wins over INACTIVE in the message: an archived service is
      // deleted, so "retired" would misdescribe it. The row is kept only so old
      // nota still resolve — it can never be sold again.
      if (service.archivedAt !== null) {
        throw new ValidationError(
          `Service "${service.name}" is archived (deleted) and can no longer be sold.`
        );
      }
      if (!service.isActive) {
        throw new ValidationError(
          `Service "${service.name}" is INACTIVE and cannot be sold on a new nota.`
        );
      }
      if (disabledByBranch.has(service.id)) {
        throw new ValidationError(
          `Service "${service.name}" is disabled for this branch and cannot be sold on a new nota.`
        );
      }
      // Phase 3C: a branch-owned service is sellable ONLY in its own branch.
      // The POS picker already hides other branches' rows, but the write side
      // must hold on its own — a crafted nota must not sell another branch's
      // private line.
      if (service.branchId != null && service.branchId !== input.branchId) {
        throw new ValidationError(
          `Service "${service.name}" belongs to another branch and cannot be sold on this nota.`
        );
      }
      // A free nota still moves physical goods, so the same whole-unit rule as
      // the paid path applies: a half machine load is not a thing you can hand over.
      this.assertWholeUnit(service.unitType, item.qty, service.name);

      lines.push({
        serviceId: service.id,
        name: service.name,
        qty: item.qty,
        unitPrice: '0.00',
        subtotal: '0.00',
        notes: item.notes ?? null,
        tracksStock: service.tracksStock,
        coinOut: service.coinOut,
        category: service.category,
        grossSubtotal: '0.00',
        promoDiscount: '0.00',
        // Filled even on the free path: the field is part of the line's shape,
        // and a resolver that leaves it undefined would only fail later.
        unitType: service.unitType,
        loadReward: '0.00',
        discountLabel: null,
        discountAmount: '0.00',
        // A free nota bills nothing, so every line's net is zero. It carries no
        // payment and therefore no allocation, which is why `settledAt` stays
        // NULL even though the nota as a whole is LUNAS: a settled line means
        // money was allocated to it, and there is no money here.
        netAmount: '0.00',
        settle: item.settle === true,
      });
    }

    return lines;
  }

  /**
   * Turn the requested lines into priced rows, or refuse the whole nota.
   *
   * Wave 6 price resolution, all read INSIDE this transaction so the nota and
   * the numbers it snapshots are consistent:
   *
   *   1. the effective unit price = the branch override (`branch_service_prices`)
   *      when one exists, else the catalogue price (`services.price`);
   *   2. the ACTIVE promos are loaded once and fed to the pure resolver: among
   *      those whose windows contain the Jakarta NOW and whose target matches
   *      the line, the ONE giving the biggest discount wins — never stacked;
   *   3. the line's persisted `subtotal` is the POST-promo amount
   *      (`gross - discount`), so the item snapshot reflects what the customer
   *      is actually charged; the winning promos' discounts are accumulated
   *      into the order-level `discount` together with any manual discount.
   *
   * A client-supplied `unitPrice` is still compared against the EFFECTIVE price:
   * a stale price list on the device is a mistake worth surfacing, whether the
   * number it holds is the base or the override.
   */
  private async resolveLines(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput
  ): Promise<ResolvedLine[]> {
    const serviceIds = [...new Set(input.items.map((item) => item.serviceId))];

    const services = await tx.service.findMany({
      where: { id: { in: serviceIds } },
      select: {
        id: true,
        code: true,
        name: true,
        price: true,
        unitType: true,
        category: true,
        isActive: true,
        archivedAt: true,
        tracksStock: true,
        coinOut: true,
        branchId: true,
      },
    });

    const serviceById = new Map(services.map((service) => [service.id, service]));

    // The branch's overrides for exactly these services, read in the same
    // transaction: a price set the instant the nota is written is either in
    // this read or not yet applied — it can never be half-applied.
    const overrides = await tx.branchServicePrice.findMany({
      where: { branchId: input.branchId, serviceId: { in: serviceIds } },
      select: { serviceId: true, price: true, isActive: true },
    });
    const overrideByService = new Map(overrides.map((row) => [row.serviceId, row]));

    // Active promos only: the resolver decides windows/targets; is_active was
    // already the coarse filter. Central by design — a promo applies to every
    // branch equally.
    const activePromoRows = await tx.promo.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        type: true,
        value: true,
        targetType: true,
        targetRef: true,
        days: true,
        timeStart: true,
        timeEnd: true,
        dateStart: true,
        dateEnd: true,
      },
    });

    const now = new Date();

    // Normalise TIME (epoch Date -> 'HH:MM') and DATE (UTC midnight -> 'YYYY-MM-DD')
    // columns into the strings the pure resolver expects.
    const promos: ReadonlyArray<ResolvablePromo & { id: number; name: string }> = activePromoRows.map(
      (row) => ({
        id: row.id,
        name: row.name,
        type: row.type as 'PERSENTASE' | 'JUMLAH',
        value: row.value.toString(),
        targetType: row.targetType as 'LAYANAN' | 'KATEGORI',
        targetRef: row.targetRef,
        days: Array.isArray(row.days) ? (row.days as unknown[]).map(String) : [],
        timeStart: row.timeStart === null ? null : row.timeStart.toISOString().slice(11, 16),
        timeEnd: row.timeEnd === null ? null : row.timeEnd.toISOString().slice(11, 16),
        dateStart: row.dateStart === null ? null : row.dateStart.toISOString().slice(0, 10),
        dateEnd: row.dateEnd === null ? null : row.dateEnd.toISOString().slice(0, 10),
      })
    );

    const lines: ResolvedLine[] = [];

    for (const item of input.items) {
      const service = serviceById.get(item.serviceId);
      if (!service) {
        throw new ValidationError(
          `Service ${item.serviceId} does not exist. Refresh the price list.`
        );
      }
      // Archived wins over INACTIVE in the message: an archived service is
      // deleted, so "retired" would misdescribe it. The row is kept only so old
      // nota still resolve — it can never be sold again.
      if (service.archivedAt !== null) {
        throw new ValidationError(
          `Service "${service.name}" is archived (deleted) and can no longer be sold.`
        );
      }
      if (!service.isActive) {
        throw new ValidationError(
          `Service "${service.name}" is INACTIVE and cannot be sold on a new nota.`
        );
      }

      // Phase 3C: a branch-owned service is sellable ONLY in its own branch —
      // same rule as resolveFreeLines, on the paid path.
      if (service.branchId != null && service.branchId !== input.branchId) {
        throw new ValidationError(
          `Service "${service.name}" belongs to another branch and cannot be sold on this nota.`
        );
      }

      // KG is sold by weight; every other unit is counted, so a fraction is a
      // typo. The wording per unit lives in the shared guard.
      this.assertWholeUnit(service.unitType, item.qty, service.name);

      const overrideRow = overrideByService.get(service.id) ?? null;

      // The branch's OWN availability, on top of the central one. A service
      // the catalogue still sells but this outlet switched off must not be
      // sellable here — the POS picker already hides it, and this is the write
      // side holding on its own so a stale device cannot slip a nota through.
      if (overrideRow !== null && !overrideRow.isActive) {
        throw new ValidationError(
          `Service "${service.name}" is disabled for this branch and cannot be sold on a new nota.`
        );
      }

      const overridePrice = overrideRow === null ? null : overrideRow.price.toString();

      const resolved = resolveLinePrice(
        {
          serviceId: service.id,
          code: service.code,
          category: service.category,
          basePrice: service.price.toString(),
          overridePrice,
        },
        item.qty,
        promos,
        now
      );

      // A device price must match the EFFECTIVE price — the override when one
      // exists, else the catalogue value.
      this.assertPriceMatches(item.unitPrice, resolved.unitPrice, service.name);

      lines.push({
        serviceId: service.id,
        name: service.name,
        qty: item.qty,
        unitPrice: resolved.unitPrice,
        subtotal: resolved.subtotal,
        notes: item.notes ?? null,
        tracksStock: service.tracksStock,
        coinOut: service.coinOut,
        category: service.category,
        grossSubtotal: resolved.grossSubtotal,
        promoDiscount: resolved.discount,
        unitType: service.unitType,
        // The LOAD reward is decided at NOTA level (one per nota, most expensive
        // LOAD line) after every line is priced, so it starts empty here.
        loadReward: '0.00',
        discountLabel: null,
        discountAmount: resolved.discount,
        // `resolveLinePrice` already returns the net as `subtotal` (gross minus
        // the winning catalogue promo); the reward, applied later, rewrites both.
        netAmount: resolved.subtotal,
        settle: item.settle === true,
      });
    }

    return lines;
  }

  /**
   * KG is sold by weight. ITEM/COIN/SASET/LOAD/JERIGEN are counted, so a
   * fraction is a typo: one LOAD is one machine run, one JERIGEN is one jerry
   * can. Refuse the line instead of rounding it, because rounding a load
   * silently changes what the customer pays.
   *
   * Shared by the paid path and the free-nota path: both write real order
   * lines, so both must speak the same unit vocabulary.
   */
  private assertWholeUnit(unitType: string, qty: string, serviceName: string): void {
    if (unitType === 'KG' || /^\d+$/.test(qty)) return;

    const unitWord =
      unitType === 'COIN'
        ? 'coin'
        : unitType === 'LOAD'
          ? 'machine load'
          : unitType === 'JERIGEN'
            ? 'jerry can'
            : 'piece';

    throw new ValidationError(
      `"${serviceName}" is sold per ${unitWord}, ` +
        `so qty must be a whole number (got ${qty}).`
    );
  }

  private assertPriceMatches(declared: string | undefined, actual: string, name: string): void {
    if (declared === undefined) return;

    if (compareMoney(declared, actual) !== 0) {
      throw new ValidationError(
        `The price of "${name}" is ${actual}, not ${declared}. Refresh the price list and try again.`
      );
    }
  }

  /**
   * Take the sold stock-tracked ITEMs off the shelf and record each movement.
   *
   * Availability is read inside the transaction, so two cashiers selling the last
   * bar of soap at the same instant cannot both succeed on a count that was
   * checked a moment earlier.
   */
  private async deductAccessoryStock(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput,
    lines: ResolvedLine[],
    code: string
  ): Promise<void> {
    const needed = new Map<number, number>();
    const names = new Map<number, string>();

    for (const line of lines) {
      if (!line.tracksStock) continue;
      needed.set(line.serviceId, (needed.get(line.serviceId) ?? 0) + Number(line.qty));
      names.set(line.serviceId, line.name);
    }

    if (needed.size === 0) return;

    const serviceIds = [...needed.keys()];
    const stocks = await tx.branchStock.findMany({
      where: { branchId: input.branchId, serviceId: { in: serviceIds } },
    });
    const stockByService = new Map(stocks.map((stock) => [stock.serviceId, stock]));

    for (const serviceId of serviceIds) {
      const quantity = needed.get(serviceId) ?? 0;
      const stock = stockByService.get(serviceId);
      const before = stock?.quantity ?? 0;

      if (quantity > before) {
        throw new ValidationError(
          `Not enough "${names.get(serviceId)}" on this branch's shelf: ${before} left, ` +
            `${quantity} requested.`
        );
      }

      const after = before - quantity;

      await tx.branchStock.upsert({
        where: { branchId_serviceId: { branchId: input.branchId, serviceId } },
        update: { quantity: after },
        create: { branchId: input.branchId, serviceId, quantity: after },
      });

      await tx.stockMovement.create({
        data: {
          branchId: input.branchId,
          serviceId,
          type: 'SALE',
          quantity: -quantity,
          quantityBefore: before,
          quantityAfter: after,
          note: `Order ${code}`,
          createdById: input.createdById,
        },
      });
    }
  }

  /**
   * Append ONE auto-JUAL coin movement for the nota: the sum over its lines of
   * `services.coin_out × qty` for coin-dispensing services. JUAL is
   * system-generated — a client can never file one through the API. The
   * movement is written in the same transaction as the nota, so coins can
   * never leave the drawer without a nota that explains them.
   */
  private async recordCoinSale(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput,
    lines: ResolvedLine[],
    orderId: number,
    code: string
  ): Promise<void> {
    let coins = 0;
    for (const line of lines) {
      if (line.coinOut <= 0) continue;
      coins += line.coinOut * Number(line.qty);
    }

    if (coins === 0) return;

    await tx.coinMovement.create({
      data: {
        branchId: input.branchId,
        type: 'JUAL',
        quantity: -coins,
        orderId,
        actorId: input.createdById,
        note: `Order ${code}`,
      },
    });
  }

  /**
   * Decide which lines this payment settles, or refuse it.
   *
   * Returns the lines named by `input.itemIds` once every guard passes, and an
   * empty array when the payment names no line — the money then reduces the nota
   * balance exactly as it did before this feature existed.
   *
   * Every guard is a 400 because every one of them is a client mistake: an id
   * from another nota, a line that is already paid for, a sum that does not
   * match the money, and a nota whose manual discount makes per-line settlement
   * impossible to express at all.
   */
  private resolveSettlementTargets(
    input: ApplyPaymentInput,
    order: { code: string; discount: unknown },
    items: SettleableItem[]
  ): SettleableItem[] {
    if (input.itemIds === undefined) return [];

    // A repeated id would be summed twice, which is how a wrong amount can slip
    // past the exact-sum guard below.
    if (new Set(input.itemIds).size !== input.itemIds.length) {
      throw new ValidationError(
        'itemIds names the same line twice. A line is settled once, so every id may appear only once.'
      );
    }

    const byId = new Map(items.map((item) => [item.id, item]));

    const foreign = input.itemIds.filter((id) => !byId.has(id));
    if (foreign.length > 0) {
      throw new ValidationError(`Line(s) ${foreign.join(', ')} do not belong to nota ${order.code}.`);
    }

    const settling = input.itemIds.map((id) => byId.get(id) as SettleableItem);

    for (const item of settling) {
      if (item.settledAt !== null) {
        // Name the lines that ARE open: the till usually got here by sending
        // every line of a nota it printed earlier, and it can only recover if
        // the failure tells it which ids to send instead.
        const open = items.filter((row) => row.settledAt === null).map((row) => row.id);
        const hint =
          open.length === 0
            ? 'Nothing is open on this nota any more.'
            : `Still open: ${open.join(', ')}.`;

        throw new ValidationError(
          `Line ${item.id} ("${item.name}") is already settled. A line is paid for once; settle ` +
            `the lines that are still open, or the nota balance. ${hint}`
        );
      }
    }

    const lineSum = sumMoney(settling.map((item) => String(item.netAmount)));

    // A free or fully discounted line has nothing to pay for, and a zero-amount
    // allocation is forbidden by the table's own CHECK.
    if (compareMoney(lineSum, '0.00') === 0) {
      throw new ValidationError(
        `Line(s) ${settling.map((item) => item.id).join(', ')} add up to 0.00, so there is nothing ` +
          'to settle on them.'
      );
    }

    if (compareMoney(lineSum, input.amount) !== 0) {
      throw new ValidationError(
        `The selected line(s) add up to ${lineSum} but this payment is ${input.amount}. A line is ` +
          'settled in full, so the two figures must match exactly.'
      );
    }

    // A MANUAL nota-level discount is not allocated to any line, so on such a
    // nota the lines add up to MORE than the nota total and no per-line sum can
    // ever equal the money that closes the balance. Derivable without a new
    // column: the manual part is whatever the nota discount carries beyond the
    // per-line discounts (catalogue promo + LOAD reward, both on the line).
    const manualDiscount = subtractMoney(
      String(order.discount),
      sumMoney(items.map((item) => String(item.discountAmount)))
    );

    if (compareMoney(manualDiscount, '0.00') > 0) {
      throw new ValidationError(
        `Nota ${order.code} carries a manual discount of ${manualDiscount} that is not allocated to ` +
          'any line, so per-line settlement is not available on it; settle the nota balance instead.'
      );
    }

    return settling;
  }

  /**
   * Apply money to an existing nota.
   *
   * The order row is locked FOR UPDATE before the balance is read. Without the
   * lock two concurrent payments both see the same remaining balance and the
   * second one overshoots — the CHECK constraint would catch it, but as an opaque
   * 500 instead of a clear 400.
   */
  async applyPayment(input: ApplyPaymentInput): Promise<OrderView> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${input.orderId} FOR UPDATE`;

      const order = await tx.order.findFirst({
        where: { id: input.orderId, branchId: input.branchId },
        select: {
          id: true,
          code: true,
          status: true,
          total: true,
          paidAmount: true,
          // The nota-level manual discount, needed to decide whether per-line
          // settlement is expressible on this nota at all (see below).
          discount: true,
        },
      });

      if (!order) throw new NotFoundError('Order');

      if (order.status === 'CANCELLED') {
        throw new ConflictError(
          `Order ${order.code} is CANCELLED. Money cannot be applied to a cancelled nota.`
        );
      }

      const total = String(order.total);
      const remaining = subtractMoney(total, String(order.paidAmount));

      if (compareMoney(input.amount, remaining) > 0) {
        throw new ValidationError(
          `The remaining balance of ${order.code} is ${remaining}, so ${input.amount} cannot be ` +
            'applied. Send the extra cash as tenderedAmount and let the change come back.'
        );
      }

      // Every line of this nota, read INSIDE the transaction and scoped to both
      // the nota and the branch, so a crafted item id from another branch or
      // another nota cannot be settled through this payment.
      const items = await tx.orderItem.findMany({
        where: { orderId: order.id, branchId: input.branchId },
        select: { id: true, name: true, netAmount: true, discountAmount: true, settledAt: true },
      });

      const settling = this.resolveSettlementTargets(input, order, items);

      const paidAmount = sumMoney([String(order.paidAmount), input.amount]);
      const bbAmount = subtractMoney(total, paidAmount);
      const now = new Date();

      const payment = await tx.payment.create({
        data: {
          branchId: input.branchId,
          orderId: order.id,
          shiftId: input.shiftId,
          method: input.method,
          amount: input.amount,
          tenderedAmount: tenderedAmountOf(input.method, input.amount, input.tenderedAmount),
          changeAmount: changeAmountOf(input.method, input.amount, input.tenderedAmount),
          reference: input.reference ?? null,
          receivedById: input.receivedById,
        },
        select: { id: true },
      });

      const settledNow = new Set<number>();

      // ── The payment named lines: attribute it to exactly those ──────────
      for (const item of settling) {
        await tx.paymentAllocation.create({
          data: {
            paymentId: payment.id,
            orderItemId: item.id,
            amount: String(item.netAmount),
          },
        });

        await tx.orderItem.update({
          where: { id: item.id },
          data: { settledAt: now },
          select: { id: true },
        });

        settledNow.add(item.id);
      }

      // ── The nota is now fully paid: settle whatever was still open ──────
      // `bb_amount = 0.00` means no line still owes anything, so every line that
      // is not settled yet is settled by this payment. Allocation rows are
      // written only when the arithmetic lines up exactly: the open lines' net
      // amounts must add up to the money this payment brought. A MANUAL nota-level
      // discount is not allocated to any line, so on such a nota the open lines
      // add up to MORE than the money and no allocation can be invented without
      // falsifying one side. In that case the line is stamped as settled and the
      // money stays on the payment row, which is what `orders.paid_amount` sums.
      if (compareMoney(bbAmount, '0.00') === 0) {
        const stillOpen = items.filter((item) => item.settledAt === null && !settledNow.has(item.id));
        const openNet = sumMoney(stillOpen.map((item) => String(item.netAmount)));
        const canAllocate = compareMoney(openNet, input.amount) === 0;

        for (const item of stillOpen) {
          // A zero-net line (a fully discounted or free line) is settled without
          // an allocation: `payment_allocations.amount` must be positive, and
          // there is no money to point at.
          if (canAllocate && compareMoney(String(item.netAmount), '0.00') > 0) {
            await tx.paymentAllocation.create({
              data: {
                paymentId: payment.id,
                orderItemId: item.id,
                amount: String(item.netAmount),
              },
            });
          }

          await tx.orderItem.update({
            where: { id: item.id },
            data: { settledAt: now },
            select: { id: true },
          });
        }
      }

      const updated = await tx.order.update({
        where: { id: order.id },
        data: { paidAmount, bbAmount },
        include: WITH_RELATIONS,
      });

      return toOrderView(updated, await resolveUserNames(userIdsOf(updated)));
    });
  }

  /**
   * Move the order along its chain.
   *
   * Cancelling puts sold accessories back on the shelf with an ADJUSTMENT
   * movement — the sale is being undone, and the shelf has to say so. It is
   * refused outright once money has been received: this system has no refund
   * flow, and pretending a paid nota never happened would leave the cash drawer
   * short by exactly the amount that was handed over.
   */
  async updateStatus(input: UpdateStatusInput): Promise<OrderView | null> {
    return prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({
        where: { id: input.orderId, branchId: input.branchId },
        include: WITH_RELATIONS,
      });

      if (!order) return null;

      if (input.status === 'CANCELLED') {
        const paid = String(order.paidAmount);

        if (toCents(paid) > 0) {
          throw new ConflictError(
            `Order ${order.code} has already taken ${paid}. Money received cannot be undone by ` +
              'cancelling: this system has no refund flow yet.'
          );
        }

        const stockServiceIds = order.items.map((item) => item.serviceId);
        const tracked = await tx.service.findMany({
          where: { id: { in: stockServiceIds }, tracksStock: true },
          select: { id: true },
        });
        const trackedIds = new Set(tracked.map((service) => service.id));

        for (const item of order.items) {
          if (!trackedIds.has(item.serviceId)) continue;

          const quantity = Number(item.qty);
          const stock = await tx.branchStock.findUnique({
            where: {
              branchId_serviceId: { branchId: input.branchId, serviceId: item.serviceId },
            },
          });
          const before = stock?.quantity ?? 0;
          const after = before + quantity;

          await tx.branchStock.upsert({
            where: {
              branchId_serviceId: { branchId: input.branchId, serviceId: item.serviceId },
            },
            update: { quantity: after },
            create: { branchId: input.branchId, serviceId: item.serviceId, quantity: after },
          });

          await tx.stockMovement.create({
            data: {
              branchId: input.branchId,
              serviceId: item.serviceId,
              type: 'ADJUSTMENT',
              quantity,
              quantityBefore: before,
              quantityAfter: after,
              note: `Cancelled order ${order.code}`,
              createdById: input.actorId,
            },
          });
        }
      }

      const data: Prisma.OrderUncheckedUpdateInput = { status: input.status };

      if (input.status === 'DONE') data.finishedAt = new Date();
      if (input.status === 'PICKED_UP') data.pickedUpAt = new Date();

      if (input.note) {
        data.notes = order.notes ? `${order.notes}\n${input.note}` : input.note;
      }

      const updated = await tx.order.update({
        where: { id: order.id },
        data,
        include: WITH_RELATIONS,
      });

      return toOrderView(updated, await resolveUserNames(userIdsOf(updated)));
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const orderRepository = new PrismaOrderRepository();
