/**
 * Garment count on the order header (orders.garment_count).
 *
 * WHY THIS SUITE EXISTS
 *
 * "Jumlah potong baju yang akan dicuci" — the number of clothing PIECES the
 * cashier counted at receipt. It is a HEADER-level column, deliberately NOT
 * derived from the order lines: a line is a service unit (2.5 KG of wash,
 * 1 SASET of soap), so no line arithmetic can produce a piece count. The value
 * is snapshotted on the nota, printed on the receipt and SUMMED in the
 * reports.
 *
 * The assertions that matter:
 *
 *   * create with garmentCount 7 -> 7 in the create response, the detail read
 *     AND the receipt read (the print contract);
 *   * create without garmentCount -> 0 ("the kasir did not count");
 *   * 1500, -1 and 2.5 are each a 400 VALIDATION_ERROR on garmentCount
 *     (0..999 whole pieces);
 *   * the shift-recap-rows report carries the sum: the cashier row, the group
 *     SUBTOTAL and the grand total each sum the pieces of the range's notas.
 *
 * Fixtures are private (branch, role, user, shift template, service) and
 * removed in `afterAll`, children before parents, so the shared live
 * `laundry_db` is left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderGarment!Passw0rd';

const email = (label: string) => `og.${label}.${RUN}@test.local`;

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
    data: { name: `ROLE-OG-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['orders', 'payments', 'receivables', 'shiftTemplates', 'reports'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu === 'orders' || menu === 'payments',
        canUpdate: menu === 'orders',
      },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-OG-${RUNU}`, name: `Order Garment Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Order Garment Kasir',
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // One all-day ACTIVE template, so every nota in this suite resolves a shift
  // regardless of the wall clock.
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

  fx.service = (
    await prisma.service.create({
      data: {
        code: `OG-KG-${RUNU}`,
        name: `Order Garment Cuci ${RUN}`,
        category: 'SELF_SERVICE',
        unitType: 'KG',
        price: '7000.00',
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

describe('order garment count', () => {
  it('stores garmentCount 7 and returns it from create, detail and receipt', async () => {
    const res = await createOrder({
      customerName: 'Garment Count Seven',
      garmentCount: 7,
      items: [{ serviceId: fx.service, qty: '2.5' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.garmentCount).toBe(7);

    const orderId = res.body.data.id as number;

    const detail = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.garmentCount).toBe(7);

    const receipt = await request(app)
      .get(`/api/orders/${orderId}/receipt`)
      .set('Authorization', `Bearer ${token}`);

    expect(receipt.status).toBe(200);
    expect(receipt.body.data.order.garmentCount).toBe(7);

    // The count really is on the order row, not merely defaulted on read.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { garmentCount: true },
    });
    expect(row.garmentCount).toBe(7);
  }, 30_000);

  it('defaults garmentCount to 0 when the client does not send it', async () => {
    const res = await createOrder({
      customerName: 'Garment Count Untouched',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.garmentCount).toBe(0);
  }, 30_000);

  it('refuses 1500 with a 400 on garmentCount', async () => {
    const res = await createOrder({
      customerName: 'Garment Count Too Big',
      garmentCount: 1500,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/garmentCount/);
  }, 30_000);

  it('refuses a negative garmentCount with a 400', async () => {
    const res = await createOrder({
      customerName: 'Garment Count Negative',
      garmentCount: -1,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/garmentCount/);
  }, 30_000);

  it('refuses a non-integer garmentCount (2.5) with a 400', async () => {
    const res = await createOrder({
      customerName: 'Garment Count Fraction',
      garmentCount: 2.5,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/garmentCount/);
  }, 30_000);

  it('sums garmentCount in the shift-recap-rows report (row, subtotal, grand, per-nota)', async () => {
    // Two more counted notas: 3 and 12 pieces. Together with the 7-piece nota
    // from the first test, the branch's business date holds 22 pieces.
    const first = await createOrder({
      customerName: 'Garment Report Three',
      garmentCount: 3,
      items: [{ serviceId: fx.service, qty: '1' }],
    });
    expect(first.status).toBe(201);

    const second = await createOrder({
      customerName: 'Garment Report Twelve',
      garmentCount: 12,
      items: [{ serviceId: fx.service, qty: '1' }],
    });
    expect(second.status).toBe(201);

    const businessDate = first.body.data.businessDate as string;

    // The test suite and the branch fixture share the LIVE database, so the
    // report is read for the whole business date and only THIS suite's notas
    // are matched by name — other rows may legitimately add to the totals.
    const res = await request(app)
      .get('/api/reports/shift-recap-rows')
      .query({ from: businessDate, to: businessDate })
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const data = res.body.data;
    expect(typeof data.grand.garmentCount).toBe('number');
    expect(data.grand.garmentCount).toBeGreaterThanOrEqual(22);

    // The group SUBTOTAL of THIS branch's group sums the same pieces.
    const group = data.groups.find(
      (g: { branchId: number; date: string }) => g.branchId === fx.branch && g.date === businessDate
    );
    expect(group).toBeTruthy();
    expect(group.subtotal.garmentCount).toBeGreaterThanOrEqual(22);

    // The cashier row of this suite's kasir carries its own sum.
    const cashierRow = data.rows.find(
      (r: { cashierUserId: number; branchId: number }) =>
        r.cashierUserId === fx.user && r.branchId === fx.branch
    );
    expect(cashierRow).toBeTruthy();
    expect(cashierRow.garmentCount).toBeGreaterThanOrEqual(22);

    // The per-nota twin carries each counted nota's own number.
    const txs = data.transactions as Array<{ customer: string; garmentCount: number }>;
    expect(txs.find((tx) => tx.customer === 'Garment Count Seven')?.garmentCount).toBe(7);
    expect(txs.find((tx) => tx.customer === 'Garment Report Three')?.garmentCount).toBe(3);
    expect(txs.find((tx) => tx.customer === 'Garment Report Twelve')?.garmentCount).toBe(12);
  }, 30_000);
});
