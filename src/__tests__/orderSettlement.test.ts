/**
 * Wave 14 — per-item settlement.
 *
 * A nota used to be paid as a whole: money went onto the balance and every line
 * was settled by whoever closed it. This wave lets the counter pay for ONE line
 * while the rest of the nota stays open, and it records that link in
 * `payment_allocations` so the ledger says which payment bought which line.
 *
 * What is worth proving, and why each one is here:
 *
 *   * creation can settle a line in the SAME request that writes the nota, and
 *     the money that bought it is allocated to it (not just stamped on it);
 *   * the exact-sum rule: a settled line is paid in FULL, so the flagged lines'
 *     net amounts must equal the money sent — one rupiah off is a 400, never a
 *     rounded allocation;
 *   * a line can be settled later by naming it in `itemIds`, and only the named
 *     lines move;
 *   * a line is settled ONCE, an id from another nota is refused, and a repeated
 *     id is refused (it would be summed twice and slip past the exact-sum guard);
 *   * paying the whole balance with no `itemIds` still settles every line, and
 *     writes allocations when the open lines add up to the money;
 *   * a MANUAL nota-level discount is not allocated to any line, so per-line
 *     settlement is impossible to express on such a nota — it is refused with a
 *     note telling the caller to settle the balance, and closing the balance
 *     stamps the lines WITHOUT inventing allocations (the documented choice);
 *   * `net_amount` is the settlement basis, so it must follow the LOAD reward: a
 *     rewarded line is settled at the post-reward price, and a fully discounted
 *     line (net 0.00) is settled with NO allocation row, because the table's own
 *     CHECK demands `amount > 0`;
 *   * `SUM(net_amount) = orders.total` on a nota with no manual discount, read
 *     straight from the database rather than from the response.
 *
 * Fixtures are private (branch, role, user, shift template, services, customers)
 * and removed in `afterAll`, children before parents — allocations before
 * payments before lines before the nota, because every FK is ON DELETE RESTRICT.
 * The LOAD promo settings singleton is GLOBAL and shared with every other suite,
 * so it is restored to the shipped default in `beforeAll`, before every test AND
 * in `afterAll`: a leaked active promo would silently discount notas in suites
 * that never asked for it.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderSettlement!Passw0rd';

const email = (label: string) => `osx.${label}.${RUN}@test.local`;

/** Prices the assertions are written against. */
const SOAP = 12000;
const WASH = 15000;
const CHEAP_LOAD = 7000;

interface Fixtures {
  branch?: number;
  role?: number;
  user?: number;
  template?: number;
  /** ITEM, 12.000 — the line that gets settled on its own. */
  soap?: number;
  /** KG, 15.000 — the line that stays open. */
  wash?: number;
  /** LOAD, 7.000 — fully zeroed by the 10.000 member reward. */
  cheapLoad?: number;
}

const fx: Partial<Fixtures> = {};
const seededOrderIds: number[] = [];
let token = '';

/** The policy every other suite expects to find when this one finishes. */
const SHIPPED_POLICY = { isActive: false, paidLoadsBefore: 5, rewardAmount: '10000.00' };

async function resetPolicy(): Promise<void> {
  await prisma.loadPromoSettings.update({ where: { id: 1 }, data: SHIPPED_POLICY });
}

async function setPolicy(next: Partial<typeof SHIPPED_POLICY>): Promise<void> {
  await prisma.loadPromoSettings.update({ where: { id: 1 }, data: next });
}

/** A fresh customer per test: the LOAD counters are derived per customer. */
async function newCustomer(label: string, isMember: boolean): Promise<number> {
  const row = await prisma.customer.create({
    data: {
      branchId: fx.branch!,
      code: `OSX-${label}-${RUNU}`,
      name: `OrderSettlement ${label} ${RUN}`,
      isMember,
    },
  });
  return row.id;
}

/**
 * Write the loads this customer already bought before the test starts.
 *
 * Hand-built on purpose: the point of the test is what the NEXT nota does, and
 * driving five extra orders through the API would only add surface for the test
 * to fail on. A quiet PAST business date keeps `daily_seq` clear of the nota the
 * test then creates through the API, which numbers today's notas.
 */
async function seedLoads(customerId: number, loads: number): Promise<number> {
  const gross = CHEAP_LOAD * loads;
  const seq = seededOrderIds.length + 1;

  const order = await prisma.order.create({
    data: {
      branchId: fx.branch!,
      code: `OSX-SEED-${RUNU}-${seq}`,
      dailySeq: seq,
      businessDate: new Date('2026-11-01T00:00:00.000Z'),
      shiftId: fx.template!,
      customerId,
      customerName: `OrderSettlement Seed ${RUN}`,
      status: 'PICKED_UP',
      subtotal: gross.toFixed(2),
      discount: '0.00',
      total: gross.toFixed(2),
      paidAmount: gross.toFixed(2),
      bbAmount: '0.00',
    },
  });
  seededOrderIds.push(order.id);

  await prisma.orderItem.create({
    data: {
      branchId: fx.branch!,
      orderId: order.id,
      serviceId: fx.cheapLoad!,
      name: `OrderSettlement Load ${RUN}`,
      qty: loads.toFixed(3),
      unitPrice: CHEAP_LOAD.toFixed(2),
      subtotal: gross.toFixed(2),
      grossAmount: gross.toFixed(2),
      discountAmount: '0.00',
      netAmount: gross.toFixed(2),
      sortOrder: 0,
    },
  });

  return order.id;
}

interface NotaLine {
  id: number;
  serviceId: number;
  name: string;
  qty: string;
  subtotal: string;
  grossAmount: string;
  discountAmount: string;
  discountLabel: string | null;
  netAmount: string;
  settled: boolean;
  settledAt: string | null;
  settlementLabel: string | null;
}

interface NotaBody {
  id: number;
  code: string;
  subtotal: string;
  discount: string;
  total: string;
  paidAmount: string;
  bbAmount: string;
  items: NotaLine[];
  payments: { id: number; amount: string }[];
  settlement: {
    settledAmount: string;
    openAmount: string;
    openItemIds: number[];
    settledLines: number;
    openLines: number;
  };
}

/**
 * Cents, for comparing money strings.
 *
 * The order payload stringifies a DECIMAL as-is, so a zero comes back as "0"
 * rather than "0.00" — a pre-existing quirk this suite's assertions live with
 * instead of restating as a rule (phase6.test.ts locks the same behaviour).
 */
const cents = (value: string): number => Math.round(Number(value) * 100);

async function postNota(body: Record<string, unknown>) {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

async function createNota(body: Record<string, unknown>): Promise<NotaBody> {
  const res = await postNota(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as NotaBody;
}

/**
 * Apply money to an existing nota.
 *
 * The route answers **201**, not 200: it creates a payment row, and the envelope
 * is the same one `POST /api/orders` uses. Every success assertion below reads
 * 201 for that reason.
 */
async function payNota(orderId: number, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/orders/${orderId}/payments`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function lineFor(nota: NotaBody, serviceId: number): NotaLine {
  const line = nota.items.find((item) => item.serviceId === serviceId);
  expect(line, `nota should carry a line for service ${serviceId}`).toBeDefined();
  return line!;
}

/** Every allocation row that points at a line of this nota. */
async function allocationsOf(orderId: number) {
  return prisma.paymentAllocation.findMany({
    where: { item: { orderId } },
    orderBy: { id: 'asc' },
  });
}

/**
 * `subtotal - discount` must equal `total`. `subtotal` is the GROSS on a line
 * exactly as it is on the nota; `netAmount` is the money a payment must name, so
 * that is the column that has to add up to `total`.
 */
function expectMoneyConsistent(nota: NotaBody): void {
  expect(cents(nota.subtotal) - cents(nota.discount)).toBe(cents(nota.total));
  const netSum = nota.items.reduce((sum, line) => sum + cents(line.netAmount), 0);
  expect(netSum).toBe(cents(nota.total));
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OSX-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  await prisma.roleMenuGrant.create({
    data: { roleId: role.id, menu: 'orders', canRead: true, canCreate: true, canUpdate: true },
  });
  // A payment route is guarded by the payments menu, not by orders.
  await prisma.roleMenuGrant.create({
    data: { roleId: role.id, menu: 'payments', canRead: true, canCreate: true },
  });
  // `useFree` needs loyalty canUpdate ON TOP of orders canCreate, otherwise the
  // free-nota guard is never reached and the test asserts the wrong 400.
  await prisma.roleMenuGrant.create({
    data: { roleId: role.id, menu: 'loyalty', canRead: true, canUpdate: true },
  });

  const branch = await prisma.branch.create({
    data: { code: `BR-OSX-${RUNU}`, name: `OrderSettlement ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: `OrderSettlement Kasir`,
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // All-day ACTIVE template: order creation and payment stamping both resolve
  // the shift that covers "now", and the seeded notas reference a real shift id.
  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `OSX Shift ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  fx.soap = (
    await prisma.service.create({
      data: {
        code: `OSX-SOAP-${RUNU}`,
        name: `OrderSettlement Soap ${RUN}`,
        unitType: 'ITEM',
        category: 'ITEM',
        price: SOAP.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  fx.wash = (
    await prisma.service.create({
      data: {
        code: `OSX-WASH-${RUNU}`,
        name: `OrderSettlement Wash ${RUN}`,
        unitType: 'KG',
        category: 'FULL_SERVICE',
        price: WASH.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  fx.cheapLoad = (
    await prisma.service.create({
      data: {
        code: `OSX-LOAD-${RUNU}`,
        name: `OrderSettlement Cheap Load ${RUN}`,
        unitType: 'LOAD',
        category: 'FULL_SERVICE',
        price: CHEAP_LOAD.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });
  expect(login.status).toBe(200);
  token = login.body.data.token as string;

  await resetPolicy();
}, 60_000);

beforeEach(async () => {
  // Every test states its own policy; this guarantees a failed test cannot leak
  // an ACTIVE promo into the next one.
  await resetPolicy();
});

afterAll(async () => {
  const branchIds = [fx.branch].filter((id): id is number => typeof id === 'number');

  // Allocation first: it points at BOTH the payment and the line with
  // ON DELETE RESTRICT, so nothing below can go before it.
  await prisma.paymentAllocation.deleteMany({ where: { item: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await resetPolicy();
  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Settling a line in the request that writes the nota
// ────────────────────────────────────────────────────────────────────────────
describe('per-item settlement — at creation', () => {
  it('settles only the flagged line and leaves the sibling open', async () => {
    const nota = await createNota({
      customerName: `Bu Settlement ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1', settle: true },
        { serviceId: fx.wash, qty: '1' },
      ],
      payments: [{ method: 'CASH', amount: SOAP.toFixed(2) }],
    });

    const soap = lineFor(nota, fx.soap!);
    const wash = lineFor(nota, fx.wash!);

    expect(soap.settled).toBe(true);
    expect(soap.settledAt).not.toBeNull();
    expect(typeof soap.settledAt).toBe('string');

    expect(wash.settled).toBe(false);
    expect(wash.settledAt).toBeNull();

    // The open line is exactly what the customer still owes.
    expect(cents(nota.bbAmount)).toBe(WASH * 100);
    expect(cents(nota.total)).toBe((SOAP + WASH) * 100);
    expect(cents(nota.paidAmount)).toBe(SOAP * 100);
    expectMoneyConsistent(nota);
  }, 30_000);

  it('writes the allocation row that links the settled line to its payment', async () => {
    const nota = await createNota({
      customerName: `Bu Allocation ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1', settle: true },
        { serviceId: fx.wash, qty: '1' },
      ],
      payments: [{ method: 'CASH', amount: SOAP.toFixed(2) }],
    });

    const soap = lineFor(nota, fx.soap!);
    const rows = await allocationsOf(nota.id);

    expect(rows).toHaveLength(1);
    expect(rows[0].orderItemId).toBe(soap.id);
    expect(cents(String(rows[0].amount))).toBe(cents(soap.netAmount));
    expect(cents(String(rows[0].amount))).toBe(SOAP * 100);

    // The money is attributed to the payment created by THIS request, not to
    // some later one: the audit trail has to survive without guessing.
    const payments = await prisma.payment.findMany({
      where: { orderId: nota.id },
      select: { id: true },
    });
    expect(payments).toHaveLength(1);
    expect(rows[0].paymentId).toBe(payments[0].id);
  }, 30_000);

  it('refuses payments that do not add up to the flagged lines exactly', async () => {
    const before = await prisma.order.count({ where: { branchId: fx.branch! } });

    const res = await postNota({
      customerName: `Bu Mismatch ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1', settle: true },
        { serviceId: fx.wash, qty: '1' },
      ],
      // One rupiah over the flagged line. Under the nota total, so the overshoot
      // guard is not what refuses this.
      payments: [{ method: 'CASH', amount: (SOAP + 1000).toFixed(2) }],
    });

    expect(res.status).toBe(400);
    const message = String(res.body.error.message);
    expect(message).toContain('12000.00');
    expect(message).toContain('13000.00');

    const after = await prisma.order.count({ where: { branchId: fx.branch! } });
    expect(after).toBe(before);
  }, 30_000);

  it('refuses a settle flag with no payment behind it', async () => {
    const res = await postNota({
      customerName: `Bu No Payment ${RUN}`,
      items: [{ serviceId: fx.soap, qty: '1', settle: true }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toContain('must be paid for');
  }, 30_000);

  it('refuses a settle flag on a loyalty free nota', async () => {
    const customer = await newCustomer('free', false);

    const res = await postNota({
      customerId: customer,
      useFree: true,
      items: [{ serviceId: fx.soap, qty: '1', settle: true }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toContain('settled by construction');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Settling a line later, by naming it
// ────────────────────────────────────────────────────────────────────────────
describe('per-item settlement — later, by itemIds', () => {
  it('settles exactly the named line and leaves the rest of the nota open', async () => {
    const nota = await createNota({
      customerName: `Bu Later ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });

    expect(cents(nota.bbAmount)).toBe((SOAP + WASH) * 100);

    const soap = lineFor(nota, fx.soap!);
    const res = await payNota(nota.id, {
      method: 'CASH',
      amount: soap.netAmount,
      itemIds: [soap.id],
    });

    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const paid = res.body.data as NotaBody;

    expect(lineFor(paid, fx.soap!).settled).toBe(true);
    expect(lineFor(paid, fx.soap!).settledAt).not.toBeNull();
    expect(lineFor(paid, fx.wash!).settled).toBe(false);
    expect(lineFor(paid, fx.wash!).settledAt).toBeNull();
    expect(cents(paid.bbAmount)).toBe(WASH * 100);

    const rows = await allocationsOf(nota.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].orderItemId).toBe(soap.id);
    expect(cents(String(rows[0].amount))).toBe(SOAP * 100);
  }, 30_000);

  it('refuses an amount that does not match the named lines exactly', async () => {
    const nota = await createNota({
      customerName: `Bu Off By One ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });
    const soap = lineFor(nota, fx.soap!);

    const res = await payNota(nota.id, {
      method: 'CASH',
      amount: (SOAP + 1000).toFixed(2),
      itemIds: [soap.id],
    });

    expect(res.status).toBe(400);
    const message = String(res.body.error.message);
    expect(message).toContain('12000.00');
    expect(message).toContain('13000.00');

    // Nothing moved: no stamp, no allocation, no money.
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: soap.id } });
    expect(item.settledAt).toBeNull();
    expect(await allocationsOf(nota.id)).toHaveLength(0);

    const order = await prisma.order.findUniqueOrThrow({ where: { id: nota.id } });
    expect(cents(String(order.paidAmount))).toBe(0);
  }, 30_000);

  it('refuses to settle the same line twice', async () => {
    const nota = await createNota({
      customerName: `Bu Twice ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });
    const soap = lineFor(nota, fx.soap!);

    const first = await payNota(nota.id, {
      method: 'CASH',
      amount: soap.netAmount,
      itemIds: [soap.id],
    });
    expect(first.status).toBe(201);

    // The balance is still 15.000, so the money itself is acceptable — the
    // refusal has to come from the line already being paid for.
    const second = await payNota(nota.id, {
      method: 'CASH',
      amount: soap.netAmount,
      itemIds: [soap.id],
    });

    expect(second.status).toBe(400);
    expect(String(second.body.error.message)).toContain('already settled');
    expect(await allocationsOf(nota.id)).toHaveLength(1);
  }, 30_000);

  it('refuses a line that belongs to another nota', async () => {
    // The target nota carries two open lines on purpose: its remaining balance
    // (27.000) is larger than the foreign line's price, so the money itself is
    // acceptable and the refusal has to come from the ownership guard.
    const first = await createNota({
      customerName: `Bu First ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });
    const second = await createNota({
      customerName: `Bu Second ${RUN}`,
      items: [{ serviceId: fx.wash, qty: '1' }],
    });

    const foreignLine = lineFor(second, fx.wash!);

    const res = await payNota(first.id, {
      method: 'CASH',
      amount: foreignLine.netAmount,
      itemIds: [foreignLine.id],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toContain('do not belong to nota');
    expect(await allocationsOf(first.id)).toHaveLength(0);

    // The other nota is untouched as well.
    const other = await prisma.orderItem.findUniqueOrThrow({ where: { id: foreignLine.id } });
    expect(other.settledAt).toBeNull();
  }, 30_000);

  it('refuses the same id twice in one payment', async () => {
    const nota = await createNota({
      customerName: `Bu Duplicate ${RUN}`,
      items: [{ serviceId: fx.soap, qty: '1' }],
    });
    const soap = lineFor(nota, fx.soap!);

    const res = await payNota(nota.id, {
      method: 'CASH',
      amount: soap.netAmount,
      itemIds: [soap.id, soap.id],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toContain('same line twice');
    expect(await allocationsOf(nota.id)).toHaveLength(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Closing the balance
// ────────────────────────────────────────────────────────────────────────────
describe('per-item settlement — closing the balance', () => {
  it('labels the line paid at drop-off so the pickup visit can collect only the rest', async () => {
    const nota = await createNota({
      customerName: `Bu Dua Kunjungan ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1', settle: true },
        { serviceId: fx.wash, qty: '1' },
      ],
      payments: [{ method: 'CASH', amount: SOAP.toFixed(2) }],
    });

    const soap = lineFor(nota, fx.soap!);
    const wash = lineFor(nota, fx.wash!);

    // The paper has to SAY the soap is paid, not merely carry a boolean: the
    // cashier at pickup reads a printed nota, and "settled: true" prints as
    // nothing at all.
    expect(soap.settlementLabel).toMatch(/^LUNAS \d{2}\/\d{2} \d{2}:\d{2}$/);
    expect(wash.settlementLabel).toBeNull();

    // The pickup visit gets the two figures it needs, without filtering lines
    // or re-adding money on the device.
    expect(nota.settlement.settledLines).toBe(1);
    expect(nota.settlement.openLines).toBe(1);
    expect(nota.settlement.openItemIds).toEqual([wash.id]);
    expect(cents(nota.settlement.openAmount)).toBe(WASH * 100);
    expect(cents(nota.settlement.settledAmount)).toBe(SOAP * 100);
    expect(cents(nota.settlement.openAmount)).toBe(cents(nota.bbAmount));

    // Paying exactly what the nota said is open closes the rest, with no
    // arithmetic on the client side.
    const closed = await payNota(nota.id, {
      method: 'CASH',
      amount: nota.settlement.openAmount,
      itemIds: nota.settlement.openItemIds,
    });
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);

    const paid = closed.body.data as NotaBody;
    expect(paid.settlement.openLines).toBe(0);
    expect(paid.settlement.openItemIds).toEqual([]);
    expect(cents(paid.settlement.openAmount)).toBe(0);
    expect(cents(paid.settlement.settledAmount)).toBe(cents(paid.total));
    expect(paid.items.every((line) => line.settlementLabel !== null)).toBe(true);
    expectMoneyConsistent(paid);
  }, 30_000);

  it('names the open lines when a payment re-sends an already settled one', async () => {
    const nota = await createNota({
      customerName: `Bu Recover ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1', settle: true },
        { serviceId: fx.wash, qty: '1' },
      ],
      payments: [{ method: 'CASH', amount: SOAP.toFixed(2) }],
    });

    const soap = lineFor(nota, fx.soap!);
    const wash = lineFor(nota, fx.wash!);

    // The classic double charge: the cashier bills the soap a second time. The
    // money fits inside the balance, so the overpay guard does not fire and the
    // refusal has to come from the line itself.
    const blocked = await payNota(nota.id, {
      method: 'CASH',
      amount: soap.netAmount,
      itemIds: [soap.id],
    });

    expect(blocked.status).toBe(400);
    const message = String(blocked.body.error.message);
    expect(message).toContain('already settled');
    // Recovery is only possible if the failure says which ids are still open.
    expect(message).toContain(`Still open: ${wash.id}.`);
  }, 30_000);

  it('settles every line when the whole balance is paid with no itemIds', async () => {
    const nota = await createNota({
      customerName: `Bu Full ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });

    const res = await payNota(nota.id, { method: 'CASH', amount: nota.total });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const paid = res.body.data as NotaBody;
    expect(cents(paid.bbAmount)).toBe(0);
    expect(paid.items.every((line) => line.settled)).toBe(true);
    expect(paid.items.every((line) => line.settledAt !== null)).toBe(true);

    // The open lines' net amounts add up to exactly the money that arrived, so
    // the allocation is expressible and must be written.
    const rows = await allocationsOf(nota.id);
    expect(rows).toHaveLength(2);
    const allocated = rows.reduce((sum, row) => sum + cents(String(row.amount)), 0);
    expect(allocated).toBe(cents(nota.total));
  }, 30_000);

  it('refuses per-line settlement on a nota with a manual discount, then closes it without inventing allocations', async () => {
    const nota = await createNota({
      customerName: `Bu Manual ${RUN}`,
      discount: '5000',
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });

    expect(cents(nota.discount)).toBe(5000 * 100);
    expect(cents(nota.total)).toBe((SOAP + WASH) * 100 - 5000 * 100);

    const soap = lineFor(nota, fx.soap!);

    // The 12.000 line IS selectable on its own and the money matches it, so the
    // exact-sum guard passes — the refusal has to come from the manual discount
    // that no line carries.
    const blocked = await payNota(nota.id, {
      method: 'CASH',
      amount: soap.netAmount,
      itemIds: [soap.id],
    });

    expect(blocked.status).toBe(400);
    const message = String(blocked.body.error.message);
    expect(message).toContain('manual discount');
    expect(message).toContain('settle the nota balance instead');
    expect(await allocationsOf(nota.id)).toHaveLength(0);

    // Settling the balance is the documented path on such a nota: the lines are
    // stamped settled, but no allocation is invented — the money the lines add
    // up to (27.000) is more than the money that arrived (22.000), and writing
    // either figure would falsify one side of the ledger.
    const closed = await payNota(nota.id, { method: 'CASH', amount: nota.total });
    expect(closed.status, JSON.stringify(closed.body)).toBe(201);

    const paid = closed.body.data as NotaBody;
    expect(cents(paid.bbAmount)).toBe(0);
    expect(paid.items.every((line) => line.settled)).toBe(true);
    expect(await allocationsOf(nota.id)).toHaveLength(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. The settlement basis is the NET, and it follows the reward
// ────────────────────────────────────────────────────────────────────────────
describe('per-item settlement — the net basis', () => {
  it('settles a rewarded line at its post-reward price and allocates nothing to a 0.00 line', async () => {
    const member = await newCustomer('reward', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    // The 10.000 reward zeroes the 7.000 load (residue forfeited), so its net is
    // 0.00 while the soap stays at catalogue price.
    const nota = await createNota({
      customerId: member,
      items: [
        { serviceId: fx.cheapLoad, qty: '1', settle: true },
        { serviceId: fx.soap, qty: '1', settle: true },
      ],
      payments: [{ method: 'CASH', amount: SOAP.toFixed(2) }],
    });

    const load = lineFor(nota, fx.cheapLoad!);
    const soap = lineFor(nota, fx.soap!);

    expect(cents(load.grossAmount)).toBe(CHEAP_LOAD * 100);
    expect(cents(load.discountAmount)).toBe(CHEAP_LOAD * 100);
    expect(cents(load.netAmount)).toBe(0);
    expect(load.settled).toBe(true);

    // The basis is the reward-adjusted price, not the catalogue price.
    expect(cents(soap.netAmount)).toBe(SOAP * 100);

    // A 0.00 line is settled without an allocation: the table's CHECK demands a
    // positive amount, and there is no money to point at.
    const rows = await allocationsOf(nota.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].orderItemId).toBe(soap.id);
    expect(cents(String(rows[0].amount))).toBe(SOAP * 100);
  }, 30_000);

  it('keeps SUM(net_amount) equal to orders.total on a clean nota', async () => {
    const nota = await createNota({
      customerName: `Bu Sum ${RUN}`,
      items: [
        { serviceId: fx.soap, qty: '1' },
        { serviceId: fx.wash, qty: '1' },
      ],
    });

    const stored = await prisma.order.findUniqueOrThrow({
      where: { id: nota.id },
      select: { total: true },
    });
    const aggregate = await prisma.orderItem.aggregate({
      where: { orderId: nota.id },
      _sum: { netAmount: true },
    });

    expect(cents(String(aggregate._sum.netAmount))).toBe(cents(String(stored.total)));
    expect(cents(String(stored.total))).toBe((SOAP + WASH) * 100);
  }, 30_000);
});
