/**
 * `POST /api/orders/preview` — the cart the till shows before it takes money.
 *
 * The Android till cannot compute the member LOAD promo by itself: the reward is
 * decided from the LEDGER (how many paid loads this member has, how many rewards
 * they already spent) and it lands on ONE line chosen by gross amount. So the
 * cart used to display full price, the cashier charged full price, and the create
 * answered `400 payments add up to X but the nota totals Y`.
 *
 * The endpoint exists to end that, and it is only worth anything if it agrees
 * with the create EXACTLY. That is the first test here: same body, same totals,
 * same per-line discount. If that assertion ever goes red the feature is worse
 * than not having it, because the till would be quoting a nota it cannot write.
 *
 * The rest of the suite covers the ways a preview could quietly become a write:
 * consuming the daily sequence, minting a member row for an abandoned cart, or
 * promoting a customer the cashier never committed to.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderPreview!Passw0rd';

const email = (label: string) => `opv.${label}.${RUN}@test.local`;

/** Prices the assertions are written against. */
const LOAD = 7000;
const SOAP = 12000;

interface Fixtures {
  branch?: number;
  role?: number;
  user?: number;
  template?: number;
  /** LOAD, 7.000 — cheaper than the 10.000 reward, so the cap bites. */
  load?: number;
  /** ITEM, 12.000 — never eligible for the LOAD promo. */
  soap?: number;
}

const fx: Partial<Fixtures> = {};
const seededOrderIds: number[] = [];
let token = '';

/** The policy every other suite expects to find when this one finishes. */
const SHIPPED_POLICY = { isActive: false, paidLoadsBefore: 5, rewardAmount: '10000.00' };

async function setPolicy(next: Partial<typeof SHIPPED_POLICY>): Promise<void> {
  await prisma.loadPromoSettings.update({ where: { id: 1 }, data: next });
}

async function resetPolicy(): Promise<void> {
  await prisma.loadPromoSettings.update({ where: { id: 1 }, data: SHIPPED_POLICY });
}

/** A fresh customer per test: the counters are derived, so a shared one leaks. */
async function newCustomer(label: string, isMember: boolean): Promise<number> {
  const row = await prisma.customer.create({
    data: {
      branchId: fx.branch!,
      code: `OPV-${label}-${RUNU}`,
      name: `OrderPreview ${label} ${RUN}`,
      isMember,
    },
  });
  return row.id;
}

/**
 * Write the loads this customer already bought, straight into the ledger.
 *
 * Hand-built on purpose: the test is about what the NEXT cart costs, and driving
 * five extra notas through the API would only add surface for the test to fail
 * on. A quiet past business date keeps `daily_seq` free for the real nota.
 */
async function seedLoads(customerId: number, loads: number): Promise<number> {
  const gross = LOAD * loads;
  const seq = seededOrderIds.length + 1;

  const order = await prisma.order.create({
    data: {
      branchId: fx.branch!,
      code: `OPV-${RUNU}-${seq}`,
      dailySeq: seq,
      businessDate: new Date('2026-11-01T00:00:00.000Z'),
      shiftId: fx.template!,
      customerId,
      customerName: `OrderPreview ${RUN}`,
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
      serviceId: fx.load!,
      name: `OrderPreview Load ${RUN}`,
      qty: loads.toFixed(3),
      unitPrice: LOAD.toFixed(2),
      subtotal: gross.toFixed(2),
      grossAmount: gross.toFixed(2),
      discountAmount: '0.00',
      sortOrder: 0,
    },
  });

  return order.id;
}

interface PreviewLine {
  serviceId: number;
  name: string;
  unitType: string;
  qty: string;
  unitPrice: string;
  subtotal: string;
  grossAmount: string;
  discountAmount: string;
  discountLabel: string | null;
  netAmount: string;
  sortOrder: number;
  settle: boolean;
}

interface PreviewBody {
  branch: { id: number; name: string } | null;
  shiftId: number;
  shiftName: string;
  businessDate: string;
  customer: {
    id: number | null;
    name: string;
    code: string | null;
    isMember: boolean;
    becomesMember: boolean;
  };
  items: PreviewLine[];
  subtotal: string;
  discount: string;
  total: string;
  paidAmount: string;
  bbAmount: string;
  loadPromo: {
    isActive: boolean;
    paidLoadsBefore: number;
    rewardAmount: string;
    totalLoads: number;
    rewardsUsed: number;
    rewardsAvailable: number;
    applied: string;
    discountLabel: string | null;
    loadsInCart: number;
  } | null;
  warnings: string[];
}

async function preview(body: Record<string, unknown>): Promise<PreviewBody> {
  const res = await request(app)
    .post('/api/orders/preview')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data as PreviewBody;
}

async function previewStatus(
  body: Record<string, unknown>
): Promise<{ status: number; message: string }> {
  const res = await request(app)
    .post('/api/orders/preview')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  return { status: res.status, message: res.body?.error?.message ?? '' };
}

interface NotaBody {
  id: number;
  code: string;
  dailySeq: number;
  subtotal: string;
  discount: string;
  total: string;
  bbAmount: string;
  items: Array<{
    serviceId: number;
    subtotal: string;
    grossAmount: string;
    discountAmount: string;
    discountLabel: string | null;
  }>;
}

async function createNota(body: Record<string, unknown>): Promise<NotaBody> {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as NotaBody;
}

async function createStatus(
  body: Record<string, unknown>
): Promise<{ status: number; message: string }> {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  return { status: res.status, message: res.body?.error?.message ?? '' };
}

/**
 * The business date the server files a nota under, mirrored so the test can read
 * the same `daily_seq` window. A shift that crosses midnight is out of scope
 * here — the all-day template used below starts at 00:00.
 */
function todayDateOnly(): Date {
  const jakarta = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
  return new Date(`${jakarta}T00:00:00.000Z`);
}

/** `subtotal - discount` must equal `total`, and the lines must add up to it. */
function expectPreviewConsistent(cart: PreviewBody): void {
  const cents = (value: string) => Math.round(Number(value) * 100);
  expect(cents(cart.subtotal) - cents(cart.discount)).toBe(cents(cart.total));

  // `subtotal` is the gross on a cart line exactly as it is on a nota line, so
  // the gross adds up to the cart's subtotal...
  const grossSum = cart.items.reduce((sum, line) => sum + cents(line.subtotal), 0);
  expect(grossSum).toBe(cents(cart.subtotal));

  // ...and the net adds up to what the customer owes. A till that mixes the two
  // (net line minus the line's own discount) cuts the promo twice.
  const netSum = cart.items.reduce((sum, line) => sum + cents(line.netAmount), 0);
  expect(netSum).toBe(cents(cart.total));

  for (const line of cart.items) {
    expect(cents(line.subtotal)).toBe(cents(line.grossAmount));
    expect(cents(line.subtotal) - cents(line.discountAmount)).toBe(cents(line.netAmount));
  }
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OPV-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: role.id, menu: 'orders', canRead: true, canCreate: true },
  });

  const branch = await prisma.branch.create({
    data: { code: `BR-OPV-${RUNU}`, name: `OrderPreview ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: `OrderPreview Kasir`,
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // All-day ACTIVE template: both routes resolve the shift that covers "now",
  // and the seeded notas reference a shift id the FK must find.
  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `OPV Shift ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  fx.load = (
    await prisma.service.create({
      data: {
        code: `OPV-LOAD-${RUNU}`,
        name: `OrderPreview Load ${RUN}`,
        unitType: 'LOAD',
        category: 'FULL_SERVICE',
        price: LOAD.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  fx.soap = (
    await prisma.service.create({
      data: {
        code: `OPV-SOAP-${RUNU}`,
        name: `OrderPreview Soap ${RUN}`,
        unitType: 'ITEM',
        category: 'FULL_SERVICE',
        price: SOAP.toFixed(2),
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

  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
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
// 1. The whole point: preview and create cannot disagree
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders/preview — agrees with the create', () => {
  it('quotes the same totals and the same per-line reward the create writes', async () => {
    await setPolicy({ isActive: true, paidLoadsBefore: 5, rewardAmount: '10000.00' });

    const member = await newCustomer('agree', true);
    await seedLoads(member, 5);

    // qty 3 on purpose: the cap has to be the LINE BALANCE (21.000 - 10.000 =
    // 11.000), not the unit price (7.000) — the qty>1 case that a
    // per-unit cap used to get wrong.
    const body = {
      customerId: member,
      items: [{ serviceId: fx.load, qty: '3' }],
    };

    const cart = await preview(body);

    expect(cart.loadPromo).not.toBeNull();
    expect(cart.loadPromo!.rewardsAvailable).toBe(1);
    expect(cart.loadPromo!.totalLoads).toBe(5);
    expect(cart.loadPromo!.loadsInCart).toBe(3);
    expect(Number(cart.loadPromo!.applied)).toBe(10000);
    expect(cart.loadPromo!.discountLabel).toBe('POTONGAN LOAD KE-6');

    const line = cart.items[0];
    expect(line.unitType).toBe('LOAD');
    expect(Number(line.grossAmount)).toBe(3 * LOAD);
    expect(Number(line.discountAmount)).toBe(10000);
    expect(Number(line.netAmount)).toBe(3 * LOAD - 10000);
    expect(Number(cart.total)).toBe(3 * LOAD - 10000);
    expectPreviewConsistent(cart);

    // The cart spends the member's only reward, so the till is told.
    expect(cart.warnings.some((w) => w.includes('last available reward'))).toBe(true);

    const nota = await createNota(body);

    expect(Number(nota.total)).toBe(Number(cart.total));
    expect(Number(nota.subtotal)).toBe(Number(cart.subtotal));
    expect(Number(nota.discount)).toBe(Number(cart.discount));

    const created = nota.items[0];
    expect(created.discountLabel).toBe(line.discountLabel);
    expect(Number(created.discountAmount)).toBe(Number(line.discountAmount));
    expect(Number(created.subtotal)).toBe(Number(line.subtotal));
    expect(Number(created.grossAmount)).toBe(Number(line.grossAmount));
  }, 30_000);

  it('warns instead of discounting when the member has a reward but no LOAD line', async () => {
    await setPolicy({ isActive: true, paidLoadsBefore: 5, rewardAmount: '10000.00' });

    const member = await newCustomer('noline', true);
    await seedLoads(member, 5);

    const cart = await preview({
      customerId: member,
      items: [{ serviceId: fx.soap, qty: '1' }],
    });

    expect(cart.loadPromo!.rewardsAvailable).toBe(1);
    expect(Number(cart.loadPromo!.applied)).toBe(0);
    expect(cart.loadPromo!.discountLabel).toBeNull();
    expect(Number(cart.total)).toBe(SOAP);
    expect(cart.warnings.some((w) => w.includes('no LOAD line'))).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. A preview must not be a write
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders/preview — writes nothing', () => {
  it('leaves the ledger, the member register and the daily sequence untouched', async () => {
    await setPolicy({ isActive: true, paidLoadsBefore: 5, rewardAmount: '10000.00' });

    const member = await newCustomer('nowrite', true);
    await seedLoads(member, 5);

    const branchId = fx.branch!;
    const dateOnly = todayDateOnly();

    const countOrders = () => prisma.order.count({ where: { branchId } });
    const countItems = () => prisma.orderItem.count({ where: { branchId } });
    const countPayments = () => prisma.payment.count({ where: { branchId } });
    const countCustomers = () => prisma.customer.count({ where: { branchId } });
    const maxSeq = async () =>
      (
        await prisma.order.findFirst({
          where: { branchId, businessDate: dateOnly },
          orderBy: { dailySeq: 'desc' },
          select: { dailySeq: true },
        })
      )?.dailySeq ?? 0;

    const before = {
      orders: await countOrders(),
      items: await countItems(),
      payments: await countPayments(),
      customers: await countCustomers(),
      seq: await maxSeq(),
    };

    // Twice, with money attached, and once as a walk-in asking to be enrolled:
    // the three shapes that could each leak a write.
    await preview({ customerId: member, items: [{ serviceId: fx.load, qty: '3' }] });
    await preview({
      customerId: member,
      items: [{ serviceId: fx.load, qty: '3' }],
      payments: [{ method: 'CASH', amount: '11000' }],
    });
    await preview({
      customerName: `OrderPreview Walkin ${RUN}`,
      becomeMember: true,
      items: [{ serviceId: fx.soap, qty: '1' }],
    });

    expect(await countOrders()).toBe(before.orders);
    expect(await countItems()).toBe(before.items);
    expect(await countPayments()).toBe(before.payments);
    // The abandoned cart must not leave a member row behind.
    expect(await countCustomers()).toBe(before.customers);
    // Nothing consumed the sequence: the next real nota still gets the next one.
    expect(await maxSeq()).toBe(before.seq);

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.load, qty: '3' }],
    });
    // `dailySeq` is not on the wire, so read it off the code: IST-YYMMDD-NNN.
    expect(nota.code.endsWith(String(before.seq + 1).padStart(3, '0'))).toBe(true);
  }, 40_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. The membership tick prices the nota without promoting the row
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders/preview — becomeMember', () => {
  it('reports the effective membership but never promotes the stored row', async () => {
    await setPolicy({ isActive: true, paidLoadsBefore: 5, rewardAmount: '10000.00' });

    // A non-member with five loads already on the ledger: ticking the box is the
    // ONLY thing that unlocks the reward, so this is exactly the case a preview
    // reading `customers.is_member` alone would quote wrong.
    const customer = await newCustomer('promote', false);
    await seedLoads(customer, 5);

    const body = {
      customerId: customer,
      becomeMember: true,
      items: [{ serviceId: fx.load, qty: '3' }],
    };

    const cart = await preview(body);

    expect(cart.customer.isMember).toBe(true);
    expect(cart.customer.becomesMember).toBe(true);
    expect(Number(cart.loadPromo!.applied)).toBe(10000);
    expect(Number(cart.total)).toBe(3 * LOAD - 10000);

    // The row itself is still untouched: the cashier has not committed.
    const stored = await prisma.customer.findUnique({
      where: { id: customer },
      select: { isMember: true },
    });
    expect(stored!.isMember).toBe(false);

    const nota = await createNota(body);
    expect(Number(nota.total)).toBe(Number(cart.total));

    // ... and the create is what actually promotes it.
    const promoted = await prisma.customer.findUnique({
      where: { id: customer },
      select: { isMember: true },
    });
    expect(promoted!.isMember).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Guards that depend on money only run when money is sent
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders/preview — payment guards', () => {
  it('refuses an overpay at cart time with the message the create gives', async () => {
    const member = await newCustomer('overpay', true);

    const body = {
      customerId: member,
      items: [{ serviceId: fx.load, qty: '1' }],
      payments: [{ method: 'CASH', amount: '12000' }],
    };

    const cart = await previewStatus(body);
    expect(cart.status).toBe(400);
    expect(cart.message).toContain('payments add up to');

    const nota = await createStatus(body);
    expect(nota.status).toBe(400);
    expect(nota.message).toBe(cart.message);
  }, 30_000);

  it('prices a settle:true line with no payment yet, while the create still refuses it', async () => {
    const member = await newCustomer('settle', true);

    const body = {
      customerId: member,
      items: [{ serviceId: fx.soap, qty: '1', settle: true }],
    };

    // At cart time the cash has not been typed, so the preview must answer.
    const cart = await preview(body);
    expect(cart.items[0].settle).toBe(true);
    expect(Number(cart.total)).toBe(SOAP);
    expect(Number(cart.bbAmount)).toBe(SOAP);

    // The create is where the rule bites.
    const nota = await createStatus(body);
    expect(nota.status).toBe(400);
    expect(nota.message).toContain('settle: true');
  }, 30_000);
});
