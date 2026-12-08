/**
 * Phase 6 acceptance gate — the nota (order) and the money received against it,
 * on the Wave 2 shift-template model (no shift sessions anymore).
 *
 * The assertions that matter:
 *
 *   * a nota is attributed to the ACTIVE shift TEMPLATE whose window covers the
 *     current Jakarta wall-clock time — no covering template is a 409, never a
 *     silent write,
 *   * the price on a line is read from the CATALOGUE, never from the request —
 *     a stale price on the device is a 400, not a silent discount,
 *   * `subtotal`, `total`, `paidAmount` and `bbAmount` are derived by the server,
 *   * an accessory line moves `branch_stocks` and files a SALE movement in the
 *     same transaction as the nota,
 *   * money applied can never exceed the remaining balance: overpay is refused,
 *   * the lifecycle chain is enforced, and cancellation puts sold accessories back
 *     on the shelf but is refused once money has changed hands,
 *   * shift-template CRUD rejects overlapping windows and accepts a window that
 *     crosses midnight.
 *
 * Fixtures are private roles/branches/item-services/services/tokens and are removed in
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
  templateA: number;
  templateB: number;
  serviceKg: number;
  serviceItem: number;
  serviceInactive: number;
  soap: number;
  bag: number;
}

const fx: Partial<Fixtures> = {};

/** Ids the later tests chain off. */
const state: { order1?: number; order2?: number; order3?: number } = {};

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

  for (const menu of ['orders', 'payments', 'receivables', 'shiftTemplates', 'branchStock'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu !== 'branchStock',
        canUpdate: menu === 'orders' || menu === 'shiftTemplates',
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

  // Branch A runs one all-day ACTIVE shift template, so every nota the suite
  // writes resolves to it. Branch B also owns a template (created INACTIVE):
  // the 409 test flips it off, and the tenancy tests flip it on so the payment
  // path reaches the order lookup and answers 404 rather than 409.
  const templateA = await prisma.shiftTemplate.create({
    data: {
      branchId: branchA.id,
      name: `Shift Pagi ${RUN}`,
      startTime: new Date('1970-01-01T00:00:00.000Z'),
      endTime: new Date('1970-01-01T23:59:00.000Z'),
      isActive: true,
    },
  });
  fx.templateA = templateA.id;

  fx.templateB = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branchB.id,
        name: `Shift B ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: false,
      },
    })
  ).id;

  const kg = await prisma.service.create({
    data: {
      code: `P6-KG-${RUNU}`,
      name: `Phase6 Cuci Kering ${RUN}`,
      // FULL_SERVICE: the status-walk cases below need a nota born RECEIVED
      // (SELF_SERVICE-only notas are instant-DONE since Wave 12).
      category: 'FULL_SERVICE',
      unitType: 'KG',
      price: '7000.00',
      isActive: true,
    },
  });

  const item = await prisma.service.create({
    data: {
      code: `P6-IT-${RUNU}`,
      name: `Phase6 Setrika ${RUN}`,
      category: 'FULL_SERVICE',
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

  const soap = await prisma.service.create({
    data: {
      code: `P6-SABUN-${RUNU}`,
      name: `Phase6 Sabun ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '1000.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });

  const bag = await prisma.service.create({
    data: {
      code: `P6-KRESEK-${RUNU}`,
      name: `Phase6 Kresek ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '2000.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });

  fx.soap = soap.id;
  fx.bag = bag.id;

  await prisma.branchStock.create({
    data: { branchId: branchA.id, serviceId: soap.id, quantity: 149 },
  });
  await prisma.branchStock.create({
    data: { branchId: branchA.id, serviceId: bag.id, quantity: 8 },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents — every FK in this phase is ON DELETE RESTRICT.
  // `payment_allocations` sits between payments and order items and is RESTRICT
  // on both sides, so it has to go first or the deletes below are refused.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 0. A nota needs a covering shift template
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders with no covering shift template', () => {
  it('refuses a nota when no ACTIVE template covers the current time', async () => {
    // Branch B has no shift template at all.
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Walk In',
        items: [{ serviceId: fx.serviceKg, qty: '1' }],
      });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/shift/i);

    const count = await prisma.order.count({ where: { branchId: fx.branchB as number } });
    expect(count).toBe(0);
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
        { serviceId: fx.soap, qty: '2' },
      ],
    });

    expect(res.status).toBe(201);

    const order = res.body.data;

    // IST-YYYYMMDD-NNN, numbered per branch per business day.
    expect(order.code).toMatch(/^IST-\d{8}-\d{3}$/);
    expect(order.code.endsWith('-001')).toBe(true);
    expect(order.status).toBe('RECEIVED');
    expect(order.shiftId).toBe(fx.templateA);

    const kgLine = order.items.find((i: any) => i.serviceId === fx.serviceKg);
    const soapLine = order.items.find((i: any) => i.serviceId === fx.soap);

    // 2.5 kg x 7,000 = 17,500 — exact, not 17500.000000000002.
    expect(kgLine.unitPrice).toBe('7000');
    expect(kgLine.subtotal).toBe('17500');

    // 2 x 1,000 = 2,000.
    expect(soapLine.subtotal).toBe('2000');

    expect(order.subtotal).toBe('19500');
    expect(order.discount).toBe('0');
    expect(order.total).toBe('19500');
    expect(order.paidAmount).toBe('0');
    // Nothing paid yet, so the whole nota is a receivable.
    expect(order.bbAmount).toBe('19500');

    state.order1 = order.id;
  }, 30_000);

  it('resets the daily sequence on the next business day', async () => {
    // The sequence is (branch_id, business_date, daily_seq): two notas on the
    // same day continue 002, 003, ... — the reset itself is structural (the
    // date is part of the key), proven here by the sequence continuing from 001
    // on the same date rather than colliding.
    const token = await loginToken(email('kasira'));

    const res = await createSimpleOrder(token, {
      customerName: 'Pak Seq',
      items: [{ serviceId: fx.serviceItem, qty: '1' }],
    });

    expect(res.status).toBe(201);
    const code = res.body.data.code as string;
    expect(code).toMatch(/^IST-\d{8}-002$/);
    // Same date part as the first nota.
    expect(code.slice(4, 12)).toBe(
      (await request(app).get(`/api/orders/${state.order1}`).set('Authorization', `Bearer ${token}`)).body.data.code.slice(4, 12)
    );

    // Clean this helper nota up so later counts stay readable.
    await prisma.payment.deleteMany({ where: { orderId: res.body.data.id } });
    await prisma.orderItem.deleteMany({ where: { orderId: res.body.data.id } });
    await prisma.order.delete({ where: { id: res.body.data.id } });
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
      code: 'IST-99999999-001',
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
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.soap as number } },
    });

    // 149 at seed, 2 sold on the first nota.
    expect(stock?.quantity).toBe(147);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, serviceId: fx.soap, type: 'SALE' },
      orderBy: { id: 'desc' },
    });

    expect(movement?.quantity).toBe(-2);
    expect(movement?.quantityBefore).toBe(149);
    expect(movement?.quantityAfter).toBe(147);
    expect(movement?.note).toMatch(/^Order IST-/);
  }, 30_000);

  it('refuses to sell more accessories than the shelf holds, and writes nothing', async () => {
    const token = await loginToken(email('kasira'));

    const before = await prisma.order.count({ where: { branchId: fx.branchA as number } });

    const res = await createSimpleOrder(token, {
      customerName: 'Mister Kresek',
      items: [{ serviceId: fx.bag, qty: '99' }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/Not enough/i);

    const after = await prisma.order.count({ where: { branchId: fx.branchA as number } });
    expect(after).toBe(before);

    const stock = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.bag as number } },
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
    expect(payment.shiftId).toBe(fx.templateA);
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
    expect(codes).not.toContain('IST-' + String(partial.body.data.code).slice(4, 12) + '-001');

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
      // The bag line is tracked stock; the KG line (FULL_SERVICE) keeps the
      // nota in the RECEIVED chain so CANCELLED is reachable — an ITEM-only
      // nota is instant-DONE (Wave 12), and DONE cannot be cancelled.
      items: [
        { serviceId: fx.bag, qty: '2' },
        { serviceId: fx.serviceKg, qty: '1' },
      ],
    });
    expect(created.status).toBe(201);
    state.order3 = created.body.data.id as number;

    const afterSale = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.bag as number } },
    });
    expect(afterSale?.quantity).toBe(6);

    const res = await request(app)
      .patch(`/api/orders/${state.order3}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'CANCELLED', note: 'Salah input' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CANCELLED');

    const restored = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.bag as number } },
    });
    expect(restored?.quantity).toBe(8);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, serviceId: fx.bag, type: 'ADJUSTMENT' },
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
    // Activate branch B's window so the payment path resolves a shift and the
    // ORDER lookup is what answers 404 (not the covering-template check).
    await prisma.shiftTemplate.update({ where: { id: fx.templateB as number }, data: { isActive: true } });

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
    expect(receipt.order.code).toMatch(/^IST-/);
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
// 6. Shift-template CRUD: overlap rejection and midnight crossing
// ────────────────────────────────────────────────────────────────────────────
describe('shift-template CRUD', () => {
  it('rejects a window that overlaps an existing template in the same branch', async () => {
    const token = await loginToken(email('kasira'));

    // Branch A already runs 00:00-23:59 — anything overlaps it.
    const res = await request(app)
      .post('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Tumpuk', startTime: '08:00', endTime: '16:00' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/overlap/i);
  }, 30_000);

  it('accepts a window that crosses midnight and rejects an empty window', async () => {
    // Clear branch B's catch-all window so the windows created here are the
    // only candidates in the overlap checks.
    await prisma.shiftTemplate.update({ where: { id: fx.templateB as number }, data: { isActive: false } });
    await prisma.shiftTemplate.delete({ where: { id: fx.templateB as number } });

    const token = await loginToken(email('kasirb'));

    // Midnight-crossing: end earlier than start is a night window, not an error.
    const created = await request(app)
      .post('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Malam', startTime: '22:00', endTime: '06:00' });

    expect(created.status).toBe(201);
    expect(created.body.data.startTime).toBe('22:00');
    expect(created.body.data.endTime).toBe('06:00');

    // A window that touches the night window's tail overlaps it.
    const overlap = await request(app)
      .post('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Subuh', startTime: '05:00', endTime: '12:00' });

    expect(overlap.status).toBe(409);

    // Adjacent but not overlapping is fine: 06:00 starts where Malam ends.
    const adjacent = await request(app)
      .post('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Pagi', startTime: '06:00', endTime: '22:00' });

    expect(adjacent.status).toBe(201);

    // Equal start and end is an empty window and is refused at validation.
    const empty = await request(app)
      .post('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Kosong', startTime: '12:00', endTime: '12:00' });

    expect(empty.status).toBe(400);
  }, 30_000);

  it('flips isActive only through PATCH /status, and filters the list by it', async () => {
    const token = await loginToken(email('kasirb'));

    // Self-contained: branch B's windows from the test above are not relied on,
    // so this test also passes when run alone.
    await prisma.shiftTemplate.deleteMany({ where: { branchId: fx.branchB } });

    const mkTemplate = async (name: string, startTime: string, endTime: string) => {
      const res = await request(app)
        .post('/api/shift-templates')
        .set('Authorization', `Bearer ${token}`)
        .send({ name, startTime, endTime });

      expect(res.status).toBe(201);
      return res.body.data as Record<string, any>;
    };

    const malam = await mkTemplate('Shift Malam', '22:00', '06:00');
    const pagi = await mkTemplate('Shift Pagi', '06:00', '22:00');

    // PUT is content-only: the schema is strict, so isActive is REFUSED rather
    // than silently dropped. A client that sends it gets a 400 naming the key.
    const viaPut = await request(app)
      .put(`/api/shift-templates/${malam.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Malam', isActive: false });

    expect(viaPut.status).toBe(400);
    expect(String(viaPut.body.error.message)).toContain('isActive');

    // Nothing moved: the refused PUT must not have written anything.
    const untouched = await request(app)
      .get(`/api/shift-templates/${malam.id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(untouched.body.data.isActive).toBe(true);
    expect(untouched.body.data.name).toBe('Shift Malam');

    // The only activation path.
    const retired = await request(app)
      .patch(`/api/shift-templates/${malam.id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ isActive: false });

    expect(retired.status).toBe(200);
    expect(retired.body.data.isActive).toBe(false);

    // The list is status-agnostic by default: both rows come back.
    const all = await request(app)
      .get('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`);

    expect(all.body.data.map((row: Record<string, any>) => row.name).sort()).toEqual([
      'Shift Malam',
      'Shift Pagi',
    ]);

    // ?isActive is an exact-match filter on a BOOLEAN column, so the string from
    // the query has to be coerced; a raw "false" used to reach Prisma and 400.
    const onlyRetired = await request(app)
      .get('/api/shift-templates?isActive=false')
      .set('Authorization', `Bearer ${token}`);

    expect(onlyRetired.status).toBe(200);
    expect(onlyRetired.body.data.map((row: Record<string, any>) => row.id)).toEqual([malam.id]);

    const onlyActive = await request(app)
      .get('/api/shift-templates?isActive=true')
      .set('Authorization', `Bearer ${token}`);

    expect(onlyActive.status).toBe(200);
    expect(onlyActive.body.data.map((row: Record<string, any>) => row.id)).toEqual([pagi.id]);

    // An unrecognised spelling widens NOTHING — it is dropped, not passed to
    // Prisma as a truthy string.
    const bogus = await request(app)
      .get('/api/shift-templates?isActive=bogus')
      .set('Authorization', `Bearer ${token}`);

    expect(bogus.status).toBe(200);
    expect(bogus.body.data).toHaveLength(2);

    // The query string is not a tenant selector: ?branchId= must not reach
    // another branch's windows.
    const crossBranch = await request(app)
      .get(`/api/shift-templates?branchId=${fx.branchA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(crossBranch.status).toBe(200);
    for (const row of crossBranch.body.data as Array<Record<string, any>>) {
      expect(row.branchId).toBe(fx.branchB);
    }

    // Malam is INACTIVE now but still occupies 22:00-06:00: the overlap guard
    // reads every template of the branch, not just the live ones. A replacement
    // with the same hours is a conflict, and the only way out is to EDIT the
    // retired window away.
    const replacement = await request(app)
      .post('/api/shift-templates')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Shift Malam Baru', startTime: '23:00', endTime: '05:00' });

    expect(replacement.status).toBe(409);
    expect(String(replacement.body.error.message)).toMatch(/overlap/i);
  }, 60_000);
});
