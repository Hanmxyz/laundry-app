/**
 * Cashier name + cash tendered/change on the order read model.
 *
 * WHY THIS SUITE EXISTS
 *
 * A printed nota has to answer three questions the money columns alone cannot:
 * who wrote it, how much cash the customer actually handed over, and how much
 * came back as change.
 *
 *   * `paidAmount` is the money APPLIED to the bill — it is NOT the cash
 *     received. A 10 000 nota paid with a 20 000 note has `paidAmount`
 *     "10000.00" and `tenderedAmount` "20000.00";
 *   * `tenderedAmount` / `changeAmount` at order level are CASH-only
 *     aggregates: a QRIS-only nota moved no physical money, so both are null
 *     rather than "0.00";
 *   * a nota may be written with no payment at all (`payments: []`), leaving
 *     `bbAmount` equal to `total`, and settled later through
 *     `POST /orders/:id/payments` — the response of that settle must carry the
 *     same cashier and cash figures as a read would;
 *   * the receipt payload carries all of it too, because that is what the
 *     Android client prints.
 *
 * Fixtures are private (branch, role, user, shift template, service) and
 * removed in `afterAll`, children before parents, so the shared live
 * `laundry_db` is left exactly as it was found.
 *
 * MONEY ASSERTION STYLE: a DECIMAL column serialised with `String()` loses
 * trailing zeros, so `total` / `paidAmount` / `bbAmount` come back as `"10000"`
 * and are asserted numerically. `tenderedAmount` / `changeAmount` are built by
 * the repository through `fromCents()`, so those are asserted as exact
 * two-decimal strings — that is the wire contract the printed nota relies on.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderCashier!Passw0rd';
const CASHIER_NAME = 'Order Cashier Kasir';

const email = (label: string) => `oc.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
  template: number;
  service: number;
}

const fx: Partial<Fixtures> = {};

let token = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OC-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['orders', 'payments', 'receivables', 'shiftTemplates'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: true,
        canUpdate: menu === 'orders',
      },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-OC-${RUNU}`, name: `Order Cashier Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: CASHIER_NAME,
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // One all-day ACTIVE template, so every nota resolves a shift regardless of
  // the wall clock.
  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `Shift All Day ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  // 10 000 per unit, so one unit is a 10 000 nota — the arithmetic in the
  // assertions below is then readable at a glance.
  fx.service = (
    await prisma.service.create({
      data: {
        code: `OC-KG-${RUNU}`,
        name: `Order Cashier Cuci ${RUN}`,
        category: 'SELF_SERVICE',
        unitType: 'KG',
        price: '10000.00',
        isActive: true,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });

  expect(login.status).toBe(200);
  token = login.body.data.token as string;
}, 60_000);

afterAll(async () => {
  const branchIds = typeof fx.branch === 'number' ? [fx.branch] : [];

  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  // `payment_allocations` references both payments and order items with RESTRICT,
  // so it has to be cleared before either of them is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = typeof fx.role === 'number' ? [fx.role] : [];
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('cashier name and cash tendered/change on the order read model', () => {
  it('returns cashierName on the history list alongside createdById', async () => {
    const created = await createOrder({
      customerName: 'History Walk In',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(created.status).toBe(201);

    const orderId = created.body.data.id as number;

    const list = await request(app)
      .get('/api/orders')
      .query({ limit: '50' })
      .set('Authorization', `Bearer ${token}`);

    expect(list.status).toBe(200);

    const row = (list.body.data as Array<Record<string, unknown>>).find(
      (item) => item.id === orderId
    );

    expect(row).toBeDefined();
    expect(row?.cashierName).toBe(CASHIER_NAME);
    expect(row?.createdById).toBe(fx.user);
  }, 30_000);

  it('reports cash tendered and change on a CASH overpay without inflating paidAmount', async () => {
    const res = await createOrder({
      customerName: 'Cash Overpay',
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'CASH', amount: '10000', tenderedAmount: '20000' }],
    });

    expect(res.status).toBe(201);

    const order = res.body.data as Record<string, any>;

    expect(Number(order.total)).toBe(10000);
    // paidAmount is what was APPLIED, not what was handed over.
    expect(Number(order.paidAmount)).toBe(10000);
    expect(Number(order.bbAmount)).toBe(0);
    expect(order.tenderedAmount).toBe('20000.00');
    expect(order.changeAmount).toBe('10000.00');
    expect(order.cashierName).toBe(CASHIER_NAME);

    expect(order.payments).toHaveLength(1);
    // A payment ROW is the raw DECIMAL string, so trailing zeros are trimmed.
    expect(Number(order.payments[0].tenderedAmount)).toBe(20000);
    expect(Number(order.payments[0].changeAmount)).toBe(10000);
    expect(order.payments[0].receivedByName).toBe(CASHIER_NAME);
  }, 30_000);

  it('leaves order-level tendered/change null on a QRIS-only nota', async () => {
    const res = await createOrder({
      customerName: 'Qris Only',
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'QRIS', amount: '10000', reference: `QR-${RUNU}` }],
    });

    expect(res.status).toBe(201);
    expect(Number(res.body.data.paidAmount)).toBe(10000);
    expect(Number(res.body.data.bbAmount)).toBe(0);
    expect(res.body.data.tenderedAmount).toBeNull();
    expect(res.body.data.changeAmount).toBeNull();
    // The QRIS row itself never carries cash figures either.
    expect(res.body.data.payments[0].tenderedAmount).toBeNull();
    expect(res.body.data.payments[0].changeAmount).toBeNull();
  }, 30_000);

  it('keeps bbAmount equal to total on an unpaid nota and reports no cash', async () => {
    const res = await createOrder({
      customerName: 'Belum Bayar',
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [],
    });

    expect(res.status).toBe(201);
    expect(Number(res.body.data.total)).toBe(10000);
    expect(Number(res.body.data.paidAmount)).toBe(0);
    expect(Number(res.body.data.bbAmount)).toBe(10000);
    expect(res.body.data.tenderedAmount).toBeNull();
    expect(res.body.data.changeAmount).toBeNull();
    expect(res.body.data.payments).toHaveLength(0);
  }, 30_000);

  it('carries the cash figures and cashier on the settle response', async () => {
    const created = await createOrder({
      customerName: 'Settle Later',
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [],
    });

    expect(created.status).toBe(201);
    expect(Number(created.body.data.bbAmount)).toBe(10000);

    const paid = await request(app)
      .post(`/api/orders/${created.body.data.id as number}/payments`)
      .set('Authorization', `Bearer ${token}`)
      .send({ method: 'CASH', amount: '10000', tenderedAmount: '20000' });

    expect(paid.status).toBe(201);

    const order = paid.body.data as Record<string, any>;

    expect(Number(order.paidAmount)).toBe(10000);
    expect(Number(order.bbAmount)).toBe(0);
    expect(order.tenderedAmount).toBe('20000.00');
    expect(order.changeAmount).toBe('10000.00');
    expect(order.cashierName).toBe(CASHIER_NAME);
    expect(order.payments[0].receivedByName).toBe(CASHIER_NAME);
    expect(Number(order.payments[0].tenderedAmount)).toBe(20000);
  }, 30_000);

  it('carries cashierName and tenderedAmount on the receipt payload', async () => {
    const created = await createOrder({
      customerName: 'Receipt Print',
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'CASH', amount: '10000', tenderedAmount: '20000' }],
    });

    expect(created.status).toBe(201);

    const receipt = await request(app)
      .get(`/api/orders/${created.body.data.id as number}/receipt`)
      .set('Authorization', `Bearer ${token}`);

    expect(receipt.status).toBe(200);
    expect(receipt.body.data.order.cashierName).toBe(CASHIER_NAME);
    expect(receipt.body.data.order.tenderedAmount).toBe('20000.00');
    expect(receipt.body.data.order.changeAmount).toBe('10000.00');
    expect(receipt.body.data.balance.remaining).toBe('0.00');
  }, 30_000);
});
