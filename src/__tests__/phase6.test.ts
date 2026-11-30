/**
 * Phase 6 acceptance gate — the nota (order) and the money received against it.
 *
 * This is the suite that proves the till now writes a receipt instead of a
 * spreadsheet row. The assertions that matter:
 *
 *   * the price on a line is read from the CATALOGUE, never from the request —
 *     a stale price on the device is a 400, not a silent discount,
 *   * `subtotal`, `total`, `paidAmount` and `bbAmount` are derived by the server,
 *     and the database CHECKs re-verify the arithmetic,
 *   * an accessory line moves `branch_stocks` and files a SALE movement in the
 *     same transaction as the nota,
 *   * money applied can never exceed the remaining balance: overpay is refused
 *     and the extra is expressed as `tenderedAmount` (change), not as payment,
 *   * the lifecycle chain is enforced, and cancellation puts sold accessories back
 *     on the shelf but is refused once money has changed hands,
 *   * closing the shift counts CASH takings only — QRIS never touches the drawer.
 *
 * Fixtures are private roles/branches/products/services/tokens and are removed in
 * `afterAll`, children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Phase6!Passw0rd';

const email = (label: string) => `p6.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  role: number;
  userA: number;
  userB: number;
  serviceKg: number;
  serviceItem: number;
  serviceInactive: number;
  soap: number;
  bag: number;
}

const fx: Partial<Fixtures> = {};

/** Ids the later tests chain off. */
const state: { shift?: number; order1?: number; order2?: number; order3?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/** A nota written by the cashier of branch A. */
async function createSimpleOrder(token: string, body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-P6-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['orders', 'payments', 'receivables', 'shifts', 'branchStock'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu !== 'branchStock',
        canUpdate: menu === 'orders' || menu === 'shifts',
      },
    });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-P6-A-${RUNU}`, name: `Phase6 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-P6-B-${RUNU}`, name: `Phase6 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number) =>
    prisma.user.create({
      data: {
        name: `Phase6 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId,
      },
    });

  fx.userA = (await mkUser('kasira', branchA.id)).id;
  fx.userB = (await mkUser('kasirb', branchB.id)).id;

  const kg = await prisma.service.create({
    data: {
      code: `P6-KG-${RUNU}`,
      name: `Phase6 Cuci Kering ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'KG',
      price: '7000.00',
      isActive: true,
    },
  });

  const item = await prisma.service.create({
    data: {
      code: `P6-IT-${RUNU}`,
      name: `Phase6 Setrika ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'ITEM',
      price: '5000.00',
      isActive: true,
    },
  });

  const inactive = await prisma.service.create({
    data: {
      code: `P6-OFF-${RUNU}`,
      name: `Phase6 Layanan Mati ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'KG',
      price: '9000.00',
      isActive: false,
    },
  });

  fx.serviceKg = kg.id;
  fx.serviceItem = item.id;
  fx.serviceInactive = inactive.id;

  const soap = await prisma.product.create({
    data: {
      code: `P6-SABUN-${RUNU}`,
      name: `Phase6 Sabun ${RUN}`,
      unit: 'pcs',
      price: '1000.00',
      minStock: 5,
      status: 'ACTIVE',
    },
  });

  const bag = await prisma.product.create({
    data: {
      code: `P6-KRESEK-${RUNU}`,
      name: `Phase6 Kresek ${RUN}`,
      unit: 'pcs',
      price: '2000.00',
      minStock: 5,
      status: 'ACTIVE',
    },
  });

  fx.soap = soap.id;
  fx.bag = bag.id;

  await prisma.branchStock.create({
    data: { branchId: branchA.id, productId: soap.id, quantity: 149 },
  });
  await prisma.branchStock.create({
    data: { branchId: branchA.id, productId: bag.id, quantity: 8 },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents — every FK in this phase is ON DELETE RESTRICT.
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockOpnameLine.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftSession.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.product.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 0. A nota needs a shift — the till has to be open
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders before any shift is open', () => {
  it('refuses a nota when the branch has no OPEN shift', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Walk In',
      items: [{ serviceId: fx.serviceKg, qty: '1' }],
    });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/shift/i);

    const count = await prisma.order.count({ where: { branchId: fx.branchA as number } });
    expect(count).toBe(0);
  }, 30_000);

  it('opens the shift the rest of this suite writes into', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${token}`)
      .send({ openingCash: 500_000, openingNote: 'Shift 1, Rina' });

    expect(res.status).toBe(201);
    state.shift = res.body.data.id as number;
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 1. Writing the nota
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders', () => {
  it('prices a line from the catalogue and derives every total', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Bu Rina',
      items: [
        { serviceId: fx.serviceKg, qty: '2.5' },
        { productId: fx.soap, qty: '2' },
      ],
    });

    expect(res.status).toBe(201);

    const order = res.body.data;

    // LDR-YYMMDD-NNNN, numbered per branch per business day.
    expect(order.code).toMatch(/^LDR-\d{6}-\d{4}$/);
    expect(order.code.endsWith('-0001')).toBe(true);
    expect(order.status).toBe('RECEIVED');
    expect(order.shiftId).toBe(state.shift);

    const kgLine = order.items.find((i: any) => i.serviceId === fx.serviceKg);
    const soapLine = order.items.find((i: any) => i.productId === fx.soap);

    // 2.5 kg x 7,000 = 17,500 — exact, not 17500.000000000002.
    expect(kgLine.unitPrice).toBe('7000');
    expect(kgLine.subtotal).toBe('17500');
    expect(kgLine.kind).toBe('SERVICE');

    // 2 x 1,000 = 2,000.
    expect(soapLine.subtotal).toBe('2000');
    expect(soapLine.kind).toBe('PRODUCT');

    expect(order.subtotal).toBe('19500');
    expect(order.discount).toBe('0');
    expect(order.total).toBe('19500');
    expect(order.paidAmount).toBe('0');
    // Nothing paid yet, so the whole nota is a receivable.
    expect(order.bbAmount).toBe('19500');

    state.order1 = order.id;
  }, 30_000);

  it('refuses a client-supplied total — the money is not the client to declare', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Mister Total',
      items: [{ serviceId: fx.serviceKg, qty: '1' }],
      total: '1',
      paidAmount: '1',
      bbAmount: '0',
      status: 'PICKED_UP',
      code: 'LDR-999999-0001',
    });

    expect(res.status).toBe(400);
  }, 30_000);

  it('refuses a non-integer quantity on a per-piece service', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Mister Pecahan',
      items: [{ serviceId: fx.serviceItem, qty: '1.5' }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/whole number/i);
  }, 30_000);

  it('refuses a stale price instead of silently charging it', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Mister Harga Lama',
      items: [{ serviceId: fx.serviceKg, qty: '1', unitPrice: '5000' }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/price/i);
  }, 30_000);

  it('refuses an INACTIVE service', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Mister Layanan Mati',
      items: [{ serviceId: fx.serviceInactive, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/INACTIVE/i);
  }, 30_000);

  it('refuses a nota with no customer identity at all', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      items: [{ serviceId: fx.serviceKg, qty: '1' }],
    });

    expect(res.status).toBe(400);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Accessories come off the shelf in the same transaction
// ────────────────────────────────────────────────────────────────────────────
describe('accessory lines and branch stock', () => {
  it('deducts the shelf and files a SALE movement', async () => {
    const stock = await prisma.branchStock.findUnique({
      where: { branchId_productId: { branchId: fx.branchA as number, productId: fx.soap as number } },
    });

    // 149 at seed, 2 sold on the first nota.
    expect(stock?.quantity).toBe(147);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, productId: fx.soap, type: 'SALE' },
      orderBy: { id: 'desc' },
    });

    expect(movement?.quantity).toBe(-2);
    expect(movement?.quantityBefore).toBe(149);
    expect(movement?.quantityAfter).toBe(147);
    expect(movement?.note).toMatch(/^Order LDR-/);
  }, 30_000);

  it('refuses to sell more accessories than the shelf holds, and writes nothing', async () => {
    const token = await loginToken(email('kasira'));

    const before = await prisma.order.count({ where: { branchId: fx.branchA as number } });

    const res = await createSimpleOrder(token, {
      customerName: 'Mister Kresek',
      items: [{ productId: fx.bag, qty: '99' }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/Not enough/i);

    const after = await prisma.order.count({ where: { branchId: fx.branchA as number } });
    expect(after).toBe(before);

    const stock = await prisma.branchStock.findUnique({
      where: { branchId_productId: { branchId: fx.branchA as number, productId: fx.bag as number } },
    });
    expect(stock?.quantity).toBe(8);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Money
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders/:id/payments', () => {
  it('refuses an amount above the remaining balance and points at tenderedAmount', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/orders/${state.order1}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CASH', amount: '20000', tenderedAmount: '20000' });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/remaining balance/i);
  }, 30_000);

  it('takes CASH with change, and the nota is fully paid', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/orders/${state.order1}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CASH', amount: '19500', tenderedAmount: '20000' });

    expect(res.status).toBe(201);

    const order = res.body.data;
    expect(order.paidAmount).toBe('19500');
    expect(order.bbAmount).toBe('0');

    const payment = order.payments[0];
    expect(payment.method).toBe('CASH');
    expect(payment.amount).toBe('19500');
    expect(payment.tenderedAmount).toBe('20000');
    expect(payment.changeAmount).toBe('500');
    expect(payment.shiftId).toBe(state.shift);
  }, 30_000);

  it('refuses QRIS with a tendered amount — a transfer has no change', async () => {
    const token = await loginToken(email('kasira'));

    const created = await createSimpleOrder(token, {
      customerName: 'Bu Qris',
      items: [{ serviceId: fx.serviceItem, qty: '3' }],
    });
    expect(created.status).toBe(201);
    state.order2 = created.body.data.id as number;

    const res = await request(app)
      .post(`/api/orders/${state.order2}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'QRIS', amount: '5000', tenderedAmount: '10000' });

    expect(res.status).toBe(400);
  }, 30_000);

  it('leaves a remainder as a receivable, then settles it', async () => {
    const token = await loginToken(email('kasira'));

    const partial = await request(app)
      .post(`/api/orders/${state.order2}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'QRIS', amount: '5000', reference: 'QR-123' });

    expect(partial.status).toBe(201);
    expect(partial.body.data.paidAmount).toBe('5000');
    // BB is derived: the nota totals 15,000 and 5,000 arrived.
    expect(partial.body.data.bbAmount).toBe('10000');

    const list = await request(app)
      .get('/api/receivables?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(list.status).toBe(200);
    const codes = (list.body.data as { code: string }[]).map((row) => row.code);
    expect(codes).toContain(partial.body.data.code);
    // The nota paid in full earlier is not a receivable.
    expect(codes).not.toContain('LDR-' + String(partial.body.data.code).slice(4, 10) + '-0001');

    const settled = await request(app)
      .post(`/api/orders/${state.order2}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CASH', amount: '10000' });

    expect(settled.status).toBe(201);
    expect(settled.body.data.paidAmount).toBe('15000');
    expect(settled.body.data.bbAmount).toBe('0');

    // CASH with no tenderedAmount means "exactly enough": no change row.
    const lastPayment = settled.body.data.payments[settled.body.data.payments.length - 1];
    expect(lastPayment.tenderedAmount).toBe('10000');
    expect(lastPayment.changeAmount).toBe('0');

    const after = await request(app)
      .get('/api/receivables?limit=100')
      .set('Authorization', `Bearer ${token}`);

    const remaining = (after.body.data as { code: string }[]).map((row) => row.code);
    expect(remaining).not.toContain(settled.body.data.code);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. The lifecycle chain
// ────────────────────────────────────────────────────────────────────────────
describe('PATCH /api/orders/:id/status', () => {
  it('refuses to jump from RECEIVED straight to PICKED_UP', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .patch(`/api/orders/${state.order1}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'PICKED_UP' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/RECEIVED/);
  }, 30_000);

  it('walks RECEIVED -> PROCESSING -> DONE -> PICKED_UP and stamps each step', async () => {
    const token = await loginToken(email('kasira'));

    for (const status of ['PROCESSING', 'DONE', 'PICKED_UP'] as const) {
      const res = await request(app)
        .patch(`/api/orders/${state.order1}/status`)
        .set('Authorization', `Bearer ${token}`)
        .send({ status });

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe(status);

      if (status === 'DONE') expect(res.body.data.finishedAt).toBeTruthy();
      if (status === 'PICKED_UP') expect(res.body.data.pickedUpAt).toBeTruthy();
    }
  }, 30_000);

  it('treats PICKED_UP as final', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .patch(`/api/orders/${state.order1}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'PROCESSING' });

    expect(res.status).toBe(409);
  }, 30_000);

  it('cancels an unpaid nota and puts the accessories back on the shelf', async () => {
    const token = await loginToken(email('kasira'));

    const created = await createSimpleOrder(token, {
      customerName: 'Batal Kresek',
      items: [{ productId: fx.bag, qty: '2' }],
    });
    expect(created.status).toBe(201);
    state.order3 = created.body.data.id as number;

    const afterSale = await prisma.branchStock.findUnique({
      where: { branchId_productId: { branchId: fx.branchA as number, productId: fx.bag as number } },
    });
    expect(afterSale?.quantity).toBe(6);

    const res = await request(app)
      .patch(`/api/orders/${state.order3}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'CANCELLED', note: 'Salah input' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CANCELLED');

    const restored = await prisma.branchStock.findUnique({
      where: { branchId_productId: { branchId: fx.branchA as number, productId: fx.bag as number } },
    });
    expect(restored?.quantity).toBe(8);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, productId: fx.bag, type: 'ADJUSTMENT' },
      orderBy: { id: 'desc' },
    });
    expect(movement?.quantity).toBe(2);
    expect(movement?.note).toMatch(/Cancelled order/);
  }, 30_000);

  it('refuses to cancel a nota that has already taken money', async () => {
    const token = await loginToken(email('kasira'));

    const created = await createSimpleOrder(token, {
      customerName: 'Sudah Bayar',
      items: [{ serviceId: fx.serviceItem, qty: '1' }],
    });
    expect(created.status).toBe(201);
    const orderId = created.body.data.id as number;

    const paid = await request(app)
      .post(`/api/orders/${orderId}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CASH', amount: '5000', tenderedAmount: '5000' });
    expect(paid.status).toBe(201);

    const res = await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'CANCELLED' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/refund/i);

    const row = await prisma.order.findUnique({ where: { id: orderId } });
    expect(row?.status).toBe('RECEIVED');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Tenancy and the receipt
// ────────────────────────────────────────────────────────────────────────────
describe('tenancy and receipt', () => {
  it('returns 404 when another branch reads a nota by id', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .get(`/api/orders/${state.order1}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  }, 30_000);

  it('returns 404 when another branch tries to take a payment', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .post(`/api/orders/${state.order1}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CASH', amount: '1000' });

    expect(res.status).toBe(404);
  }, 30_000);

  it('serves a receipt with the branch identity and the settled balance', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get(`/api/orders/${state.order1}/receipt`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const receipt = res.body.data;
    expect(receipt.branch.id).toBe(fx.branchA);
    expect(receipt.branch.name).toMatch(/Phase6 Branch A/);
    expect(receipt.order.code).toMatch(/^LDR-/);
    expect(receipt.order.items.length).toBe(2);
    expect(receipt.balance.total).toBe('19500.00');
    expect(receipt.balance.paid).toBe('19500.00');
    expect(receipt.balance.remaining).toBe('0.00');
    expect(receipt.balance.fullyPaid).toBe(true);
    expect(receipt.printedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  }, 30_000);

  it('lists only the caller branch notas', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get('/api/orders?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const branchIds = new Set((res.body.data as { branchId: number }[]).map((o) => o.branchId));
    expect(branchIds.size).toBe(1);
    expect(branchIds.has(fx.branchA as number)).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 6. Closing the shift counts the drawer, not the turnover
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/shifts/:id/close with payments in it', () => {
  it('expects the float plus CASH takings, and ignores QRIS', async () => {
    const token = await loginToken(email('kasira'));

    // CASH that landed in this shift: 19,500 (nota 1) + 10,000 (settlement) +
    // 5,000 (paid nota that was never cancelled) = 34,500.
    // QRIS: 5,000 on the settlement nota — never touches the drawer.
    const res = await request(app)
      .post(`/api/shifts/${state.shift}/close`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingCash: 534_500 });

    expect(res.status).toBe(200);

    const shift = res.body.data.shift;
    expect(shift.status).toBe('CLOSED');
    expect(shift.openingCash).toBe('500000');
    expect(shift.cashExpected).toBe('534500');
    expect(shift.cashVariance).toBe('0');
  }, 30_000);

  it('refuses a new nota once the shift is closed', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Setelah Tutup',
      items: [{ serviceId: fx.serviceKg, qty: '1' }],
    });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/shift/i);
  }, 30_000);
});
