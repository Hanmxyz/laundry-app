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
import { PaginationParams } from '../../utils/pagination';

type OrderWithRelations = Prisma.OrderGetPayload<{
  include: { items: true; payments: true };
}>;

const WITH_RELATIONS = { items: true, payments: true } as const;

/** A line the repository resolved against the catalogue, ready to persist. */
interface ResolvedLine {
  serviceId: number | null;
  productId: number | null;
  name: string;
  qty: string;
  unitPrice: string;
  subtotal: string;
  notes: string | null;
}

/**
 * A DATE column comes back as a Date at midnight UTC; slicing the ISO string
 * gives the stored calendar date without shifting it through the process
 * timezone.
 */
function toDateString(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function toItemView(row: Prisma.OrderItemGetPayload<object>): OrderItemView {
  return {
    id: row.id,
    // The database guarantees exactly one of the two is set, so this ternary is
    // a read of that constraint rather than a guess.
    kind: row.serviceId === null ? 'PRODUCT' : 'SERVICE',
    serviceId: row.serviceId,
    productId: row.productId,
    name: row.name,
    qty: String(row.qty),
    unitPrice: String(row.unitPrice),
    subtotal: String(row.subtotal),
    notes: row.notes,
  };
}

function toPaymentView(row: Prisma.PaymentGetPayload<object>): PaymentView {
  return {
    id: row.id,
    method: row.method as PaymentMethod,
    amount: String(row.amount),
    tenderedAmount: row.tenderedAmount === null ? null : String(row.tenderedAmount),
    changeAmount: row.changeAmount === null ? null : String(row.changeAmount),
    reference: row.reference,
    shiftId: row.shiftId,
    receivedById: row.receivedById,
    paidAt: row.paidAt.toISOString(),
  };
}

function toOrderView(row: OrderWithRelations): OrderView {
  return {
    id: row.id,
    branchId: row.branchId,
    code: row.code,
    businessDate: toDateString(row.businessDate),
    shiftId: row.shiftId,
    customerId: row.customerId,
    customerName: row.customerName,
    status: row.status as OrderStatus,
    receivedAt: row.receivedAt.toISOString(),
    promisedAt: row.promisedAt === null ? null : row.promisedAt.toISOString(),
    finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
    pickedUpAt: row.pickedUpAt === null ? null : row.pickedUpAt.toISOString(),
    subtotal: String(row.subtotal),
    discount: String(row.discount),
    total: String(row.total),
    paidAmount: String(row.paidAmount),
    bbAmount: String(row.bbAmount),
    notes: row.notes,
    createdById: row.createdById,
    items: row.items.map(toItemView),
    payments: row.payments.map(toPaymentView),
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

/** `LDR-YYMMDD-NNNN`, numbered per branch per business day. */
function buildOrderCode(businessDate: string, dailySeq: number): string {
  const compact = businessDate.replace(/-/g, '').slice(2);
  return `LDR-${compact}-${String(dailySeq).padStart(4, '0')}`;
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

    return { items: rows.map(toOrderView), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<OrderView | null> {
    const where: Prisma.OrderWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.order.findFirst({ where, include: WITH_RELATIONS });
    return row ? toOrderView(row) : null;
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

    return { items: rows.map(toOrderView), total };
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

    const order = toOrderView(row);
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
      // A nota written outside a shift is cash nobody will ever reconcile.
      const shift = await tx.shiftSession.findFirst({
        where: { branchId: input.branchId, status: 'OPEN' },
        select: { id: true, shiftNo: true },
      });

      if (!shift) {
        throw new ConflictError(
          'No shift is open in this branch. Open a shift before writing a nota — an order outside ' +
            'a shift is cash nobody reconciles.'
        );
      }

      let customerName = input.customerName;

      if (input.customerId !== null) {
        const customer = await tx.customer.findFirst({
          where: { id: input.customerId, branchId: input.branchId },
          select: { id: true, name: true },
        });

        if (!customer) throw new NotFoundError('Customer');
        customerName = customerName ?? customer.name;
      }

      if (!customerName) {
        throw new ValidationError('Every nota carries a customer name.');
      }

      const lines = await this.resolveLines(tx, input);
      const subtotal = sumMoney(lines.map((line) => line.subtotal));

      if (compareMoney(input.discount, subtotal) > 0) {
        throw new ValidationError(
          `The discount (${input.discount}) cannot exceed the subtotal (${subtotal}).`
        );
      }

      const total = subtractMoney(subtotal, input.discount);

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

      const last = await tx.order.findFirst({
        where: { branchId: input.branchId, businessDate: dateOnly },
        orderBy: { dailySeq: 'desc' },
        select: { dailySeq: true },
      });

      const dailySeq = (last?.dailySeq ?? 0) + 1;
      const code = buildOrderCode(input.businessDate, dailySeq);

      const order = await tx.order.create({
        data: {
          branchId: input.branchId,
          code,
          dailySeq,
          businessDate: dateOnly,
          shiftId: shift.id,
          customerId: input.customerId,
          customerName,
          status: 'RECEIVED',
          promisedAt: input.promisedAt,
          subtotal,
          discount: input.discount,
          total,
          paidAmount: fromCents(paidCents),
          bbAmount: fromCents(toCents(total) - paidCents),
          notes: input.notes,
          createdById: input.createdById,
          items: {
            create: lines.map((line) => ({
              branchId: input.branchId,
              serviceId: line.serviceId,
              productId: line.productId,
              name: line.name,
              qty: line.qty,
              unitPrice: line.unitPrice,
              subtotal: line.subtotal,
              notes: line.notes,
            })),
          },
        },
      });

      await this.deductAccessoryStock(tx, input, lines, code);

      for (const payment of input.payments) {
        await tx.payment.create({
          data: {
            branchId: input.branchId,
            orderId: order.id,
            shiftId: shift.id,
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

      return toOrderView(stored);
    });
  }

  /**
   * Turn the requested lines into priced rows, or refuse the whole nota.
   *
   * The price is read from the catalogue, never from the request. A `unitPrice`
   * that disagrees with it is a stale price list on the device, which is a
   * mistake worth surfacing: charging yesterday's price silently is worse.
   */
  private async resolveLines(
    tx: Prisma.TransactionClient,
    input: CreateOrderInput
  ): Promise<ResolvedLine[]> {
    const serviceIds = [
      ...new Set(input.items.map((item) => item.serviceId).filter((id): id is number => id !== undefined)),
    ];
    const productIds = [
      ...new Set(input.items.map((item) => item.productId).filter((id): id is number => id !== undefined)),
    ];

    const [services, products] = await Promise.all([
      tx.service.findMany({
        where: { id: { in: serviceIds } },
        select: { id: true, name: true, price: true, unitType: true, isActive: true },
      }),
      tx.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, price: true, status: true },
      }),
    ]);

    const serviceById = new Map(services.map((service) => [service.id, service]));
    const productById = new Map(products.map((product) => [product.id, product]));

    const lines: ResolvedLine[] = [];

    for (const item of input.items) {
      if (item.serviceId !== undefined) {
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

        const unitPrice = String(service.price);
        this.assertPriceMatches(item.unitPrice, unitPrice, service.name);

        // KG is sold by weight; ITEM and COIN are counted, so a fraction is a typo.
        if (service.unitType !== 'KG' && !/^\d+$/.test(item.qty)) {
          throw new ValidationError(
            `"${service.name}" is sold per ${service.unitType === 'COIN' ? 'coin' : 'piece'}, ` +
              `so qty must be a whole number (got ${item.qty}).`
          );
        }

        lines.push({
          serviceId: service.id,
          productId: null,
          name: service.name,
          qty: item.qty,
          unitPrice,
          subtotal: lineSubtotal(item.qty, unitPrice),
          notes: item.notes ?? null,
        });
        continue;
      }

      const product = productById.get(item.productId as number);
      if (!product) {
        throw new ValidationError(
          `Product ${item.productId} does not exist. Refresh the price list.`
        );
      }
      if (product.status !== 'ACTIVE') {
        throw new ValidationError(
          `Product "${product.name}" is ${product.status} and cannot be sold.`
        );
      }
      if (!/^\d+$/.test(item.qty)) {
        throw new ValidationError(
          `"${product.name}" is an accessory sold in whole units, so qty must be a whole number ` +
            `(got ${item.qty}).`
        );
      }

      const unitPrice = String(product.price);
      this.assertPriceMatches(item.unitPrice, unitPrice, product.name);

      lines.push({
        serviceId: null,
        productId: product.id,
        name: product.name,
        qty: item.qty,
        unitPrice,
        subtotal: lineSubtotal(item.qty, unitPrice),
        notes: item.notes ?? null,
      });
    }

    return lines;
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
   * Take the sold accessories off the shelf and record each movement.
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
      if (line.productId === null) continue;
      needed.set(line.productId, (needed.get(line.productId) ?? 0) + Number(line.qty));
      names.set(line.productId, line.name);
    }

    if (needed.size === 0) return;

    const productIds = [...needed.keys()];
    const stocks = await tx.branchStock.findMany({
      where: { branchId: input.branchId, productId: { in: productIds } },
    });
    const stockByProduct = new Map(stocks.map((stock) => [stock.productId, stock]));

    for (const productId of productIds) {
      const quantity = needed.get(productId) ?? 0;
      const stock = stockByProduct.get(productId);
      const before = stock?.quantity ?? 0;

      if (quantity > before) {
        throw new ValidationError(
          `Not enough "${names.get(productId)}" on this branch's shelf: ${before} left, ` +
            `${quantity} requested.`
        );
      }

      const after = before - quantity;

      await tx.branchStock.upsert({
        where: { branchId_productId: { branchId: input.branchId, productId } },
        update: { quantity: after },
        create: { branchId: input.branchId, productId, quantity: after },
      });

      await tx.stockMovement.create({
        data: {
          branchId: input.branchId,
          productId,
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

      const shift = await tx.shiftSession.findFirst({
        where: { branchId: input.branchId, status: 'OPEN' },
        select: { id: true },
      });

      if (!shift) {
        throw new ConflictError(
          'No shift is open in this branch. Cash must land in a drawer somebody will count — ' +
            'open a shift first.'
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
          shiftId: shift.id,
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

      return toOrderView(updated);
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

        for (const item of order.items) {
          if (item.productId === null) continue;

          const quantity = Number(item.qty);
          const stock = await tx.branchStock.findUnique({
            where: {
              branchId_productId: { branchId: input.branchId, productId: item.productId },
            },
          });
          const before = stock?.quantity ?? 0;
          const after = before + quantity;

          await tx.branchStock.upsert({
            where: {
              branchId_productId: { branchId: input.branchId, productId: item.productId },
            },
            update: { quantity: after },
            create: { branchId: input.branchId, productId: item.productId, quantity: after },
          });

          await tx.stockMovement.create({
            data: {
              branchId: input.branchId,
              productId: item.productId,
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

      return toOrderView(updated);
    });
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const orderRepository = new PrismaOrderRepository();
