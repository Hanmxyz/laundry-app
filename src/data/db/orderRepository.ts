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
import { loadPromoCounters } from './loadPromoRepository';
import { rewardsAvailableOf } from '../../domain/loadPromo/usecase';
import { planLoadReward } from '../../domain/orders/loadPromoReward';
import {
  OrderItemView,
  OrderListResult,
  OrderStatus,
  OrderView,
  PaymentMethod,
  PaymentView,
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
} from '../../domain/shared/money';
import { resolveLinePrice, ResolvablePromo } from '../../domain/orders/priceResolver';
import { PaginationParams } from '../../utils/pagination';

type OrderWithRelations = Prisma.OrderGetPayload<{
  include: { items: true; payments: true };
}>;

const WITH_RELATIONS = { items: true, payments: true } as const;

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
 * `subtotal` is the NET the customer pays for the line (gross minus every
 * discount bound to it) and `grossAmount` is the price BEFORE any discount, so
 * a receipt can print "7.000 -> 0" for a free load instead of a bare zero.
 * `discountAmount` is what came off this line (catalogue promo + LOAD reward)
 * and `discountLabel` names the reward when one landed here — null otherwise.
 */
function toItemView(row: Prisma.OrderItemGetPayload<object>): OrderItemView {
  return {
    id: row.id,
    serviceId: row.serviceId,
    name: row.name,
    qty: String(row.qty),
    unitPrice: String(row.unitPrice),
    subtotal: String(row.subtotal),
    grossAmount: String(row.grossAmount),
    discountAmount: String(row.discountAmount),
    discountLabel: row.discountLabel,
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

  return {
    id: row.id,
    branchId: row.branchId,
    code: row.code,
    businessDate: toDateString(row.businessDate),
    shiftId: row.shiftId,
    customerId: row.customerId,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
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
    items: row.items.map(toItemView),
    payments: row.payments.map((payment) => toPaymentView(payment, names)),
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
      include: {
        items: true,
        payments: true,
        branch: { select: { id: true, code: true, name: true, address: true, phone: true } },
        customer: { select: { id: true, code: true, name: true, phone: true } },
      },
    });

    if (!row) return null;

    const order = toOrderView(row, await resolveUserNames(userIdsOf(row)));
    const remaining = subtractMoney(order.total, order.paidAmount);

    return {
      branch: row.branch,
      customer: row.customer,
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
      // The covering shift template was resolved by the usecase (input.shiftId);
      // the repository writes it verbatim.
      let customerName = input.customerName;
      // A phone typed at the counter wins; otherwise a registered customer
      // supplies its own number. Both are a SNAPSHOT: a later edit to the
      // customer row must never rewrite what this nota recorded.
      let customerPhone = input.customerPhone;

      // ── Wave 11: the membership checkbox ────────────────────────────────
      // Walk-in + becomeMember: a member row is created HERE, in the same
      // transaction as the nota, and the nota is linked to it — there is no
      // window where the member exists without its first nota. The code is the
      // next free `CUST-<NNN>` in THIS branch (codes are unique per branch),
      // with a P2002 retry because two devices may read the same MAX at once.
      let customerId = input.customerId;

      if (input.becomeMember && customerId === null) {
        // A nota always carries a name (the usecase refuses one without it),
        // and the phone is already normalised by the validation layer.
        if (!customerName) {
          throw new ValidationError('Registering a walk-in as a member needs a customer name.');
        }

        for (let memberAttempt = 0; memberAttempt < 5; memberAttempt += 1) {
          // Codes sort LEXICALLY, so an operator-typed `CUST-B19B92D1` sits
          // ahead of the numeric series. parseInt() on it yields NaN, which
          // restarts the counter at CUST-001 and collides on every retry — the
          // branch could never register another member. Scan the head of the
          // descending list and take the highest code that really parses, the
          // same guard customerRepository.nextFreeCode uses.
          const candidates = await tx.customer.findMany({
            where: { branchId: input.branchId, code: { startsWith: 'CUST-' } },
            orderBy: { code: 'desc' },
            select: { code: true },
            take: 50,
          });
          const highest = candidates.find((row) => /^CUST-\d+$/.test(row.code));
          const lastSeq = highest ? Number.parseInt(highest.code.slice('CUST-'.length), 10) : 0;
          const code = `CUST-${String(lastSeq + 1).padStart(3, '0')}`;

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
            if (!isDuplicate || memberAttempt === 4) {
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

      if (customerId !== null) {
        const customer = await tx.customer.findFirst({
          where: { id: customerId, branchId: input.branchId },
          select: { id: true, name: true, phone: true },
        });

        if (!customer) throw new NotFoundError('Customer');
        customerName = customerName ?? customer.name;
        customerPhone = customerPhone ?? customer.phone;

        // becomeMember + an EXISTING customer: promote the row, in the same
        // transaction as the nota that promoted it.
        if (input.becomeMember) {
          await tx.customer.update({
            where: { id: customer.id },
            data: { isMember: true },
            select: { id: true },
          });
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
        await this.applyLoadReward(tx, input, customerId, lines);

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

        if (paidCents > toCents(total)) {
          throw new ValidationError(
            `The payments add up to ${fromCents(paidCents)} but the nota totals ${total}. ` +
              'Only the nota total is applied — send the extra cash as tenderedAmount so the change ' +
              'comes back to the customer.'
          );
        }

        paidAmount = fromCents(paidCents);
        bbAmount = fromCents(toCents(total) - paidCents);
      }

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
            create: lines.map((line) => ({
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
              notes: line.notes,
            })),
          },
        },
      });

      await this.deductAccessoryStock(tx, input, lines, code);
      await this.recordCoinSale(tx, input, lines, order.id, code);

      for (const payment of input.payments) {
        await tx.payment.create({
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
        });
      }

      const stored = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: WITH_RELATIONS,
      });

      return toOrderView(stored, await resolveUserNames(userIdsOf(stored)));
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
   *      customer is a MEMBER. A walk-in accrues nothing and earns nothing;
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
    lines: ResolvedLine[]
  ): Promise<void> {
    if (customerId === null) return;

    const settings = await tx.loadPromoSettings.findUnique({ where: { id: 1 } });
    if (!settings || !settings.isActive) return;

    const customer = await tx.customer.findFirst({
      where: { id: customerId, branchId: input.branchId },
      select: { id: true, isMember: true },
    });
    if (!customer || !customer.isMember) return;

    // Serialise the two-tills race on this customer's balance. Cheap, and only
    // taken when the promo is actually on — the shipped default (is_active = 0)
    // returns above without touching a lock.
    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} FOR UPDATE`;

    const { totalLoads, rewardsUsed } = await loadPromoCounters(tx, customerId, input.branchId);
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
        select: { id: true, code: true, status: true, total: true, paidAmount: true },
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

      const paidAmount = sumMoney([String(order.paidAmount), input.amount]);

      await tx.payment.create({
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
      });

      const updated = await tx.order.update({
        where: { id: order.id },
        data: {
          paidAmount,
          bbAmount: subtractMoney(total, paidAmount),
        },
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
